const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { tokenCount, sanitizeByProvider } = require('../providers/usage.cjs');

const FILE_NAME = 'telemetry-history.json';

function inferDriver(record) {
  if (typeof record?.driver === 'string' && /^[a-z0-9_-]{1,40}$/i.test(record.driver)) return record.driver;
  if (record?.agent === 'Claude Code') return 'claude';
  if (record?.agent === 'OpenAI Codex') return 'codex';
  if (record?.agent === 'Antigravity') return 'antigravity';
  return null;
}

function extractSessionProviderTokens(record) {
  const usage = record?.usage;
  const byProvider = sanitizeByProvider(usage?.byProvider);
  if (byProvider) return byProvider;
  const driver = inferDriver(record);
  const tokens = tokenCount(usage?.total) ?? tokenCount(usage?.current) ?? tokenCount(usage?.nativeTotal);
  if (driver && tokens !== undefined && tokens > 0) return { [driver]: tokens };
  return {};
}

function sessionModelName(record) {
  const raw = record?.effective?.model ?? record?.model;
  return typeof raw === 'string' && raw.trim() ? raw.trim().slice(0, 160) : 'Padrão';
}

function emptyState() {
  return {
    version: 1,
    archivedByProvider: {},
    providerLimits: {},
  };
}

function sanitizeLimits(limits) {
  if (!Array.isArray(limits)) return [];
  return limits
    .filter(item => item && typeof item.id === 'string' && Number.isFinite(item.remaining) && Number.isFinite(item.updatedAt))
    .slice(0, 40)
    .map(item => ({
      id: item.id,
      ...(typeof item.name === 'string' ? { name: item.name } : {}),
      ...(Number.isSafeInteger(item.minutes) && item.minutes > 0 ? { minutes: item.minutes } : {}),
      ...(item.monthly === true ? { monthly: true } : {}),
      remaining: Math.max(0, Math.min(100, item.remaining)),
      ...(Number.isSafeInteger(item.resetsAt) && item.resetsAt > 0 ? { resetsAt: item.resetsAt } : {}),
      updatedAt: item.updatedAt,
    }));
}

function createTelemetryHistoryStore(userDataDir) {
  const filePath = path.join(userDataDir, FILE_NAME);
  let queue = Promise.resolve();
  let cached = null;

  async function loadFromDisk() {
    try {
      const raw = await fs.readFile(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return emptyState();
      const archivedByProvider = {};
      if (parsed.archivedByProvider && typeof parsed.archivedByProvider === 'object') {
        for (const [driver, entry] of Object.entries(parsed.archivedByProvider)) {
          if (!/^[a-z0-9_-]{1,40}$/i.test(driver) || !entry || typeof entry !== 'object') continue;
          const byModel = {};
          if (entry.byModel && typeof entry.byModel === 'object') {
            for (const [model, stats] of Object.entries(entry.byModel)) {
              if (!stats || typeof stats !== 'object') continue;
              const tokens = tokenCount(stats.tokens) ?? 0;
              const sessions = tokenCount(stats.sessions) ?? 0;
              if (tokens > 0 || sessions > 0) byModel[model.slice(0, 160)] = { tokens, sessions };
            }
          }
          archivedByProvider[driver] = {
            tokens: tokenCount(entry.tokens) ?? 0,
            sessions: tokenCount(entry.sessions) ?? 0,
            orchestrators: tokenCount(entry.orchestrators) ?? 0,
            subagents: tokenCount(entry.subagents) ?? 0,
            lastUsedAt: typeof entry.lastUsedAt === 'string' ? entry.lastUsedAt : null,
            byModel,
          };
        }
      }
      const providerLimits = {};
      if (parsed.providerLimits && typeof parsed.providerLimits === 'object') {
        for (const [driver, limits] of Object.entries(parsed.providerLimits)) {
          if (!/^[a-z0-9_-]{1,40}$/i.test(driver)) continue;
          const clean = sanitizeLimits(limits);
          if (clean.length) providerLimits[driver] = clean;
        }
      }
      return { version: 1, archivedByProvider, providerLimits };
    } catch (error) {
      if (error.code === 'ENOENT') return emptyState();
      console.warn('Telemetry history load:', error.message);
      return emptyState();
    }
  }

  async function load() {
    await queue;
    if (!cached) cached = await loadFromDisk();
    return cached;
  }

  function edit(mutator) {
    const job = queue.then(async () => {
      if (!cached) cached = await loadFromDisk();
      const changed = mutator(cached);
      if (changed === false) return cached;
      await fs.mkdir(userDataDir, { recursive: true });
      const tmp = `${filePath}.${randomUUID()}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(cached, null, 2), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      try {
        await fs.rename(tmp, filePath);
      } finally {
        await fs.rm(tmp, { force: true }).catch(() => {});
      }
      return cached;
    });
    queue = job.then(() => undefined, () => undefined);
    return job;
  }

  function ensureProvider(state, driver) {
    if (!state.archivedByProvider[driver]) {
      state.archivedByProvider[driver] = {
        tokens: 0,
        sessions: 0,
        orchestrators: 0,
        subagents: 0,
        lastUsedAt: null,
        byModel: {},
      };
    }
    return state.archivedByProvider[driver];
  }

  function applyDeletedRecord(state, record) {
    if (!record || typeof record !== 'object') return false;
    const primaryDriver = inferDriver(record);
    const providerTokens = extractSessionProviderTokens(record);
    const driversToRecord = new Set(Object.keys(providerTokens));
    if (primaryDriver) driversToRecord.add(primaryDriver);
    if (!driversToRecord.size) return false;

    const model = sessionModelName(record);
    const timestamp = typeof record.endedAt === 'string' ? record.endedAt
      : typeof record.startedAt === 'string' ? record.startedAt : null;
    const isSubagent = record.mode === 'background-subagent';

    for (const driver of driversToRecord) {
      const entry = ensureProvider(state, driver);
      const tokens = providerTokens[driver] ?? 0;
      entry.tokens += tokens;
      if (driver === primaryDriver || (!primaryDriver && tokens > 0)) {
        entry.sessions += 1;
        if (isSubagent) entry.subagents += 1;
        else entry.orchestrators += 1;
        const modelEntry = entry.byModel[model] ?? { tokens: 0, sessions: 0 };
        modelEntry.tokens += tokens;
        modelEntry.sessions += 1;
        entry.byModel[model] = modelEntry;
      } else if (tokens > 0) {
        const modelEntry = entry.byModel['Padrão'] ?? { tokens: 0, sessions: 0 };
        modelEntry.tokens += tokens;
        entry.byModel['Padrão'] = modelEntry;
      }
      if (timestamp && (!entry.lastUsedAt || timestamp > entry.lastUsedAt)) {
        entry.lastUsedAt = timestamp;
      }
    }
    return true;
  }

  async function collectSessionsFromTrash(storage, trashId) {
    const sessionsDir = path.join(storage, 'trash', trashId, 'payload', 'sessions');
    let files;
    try {
      files = await fs.readdir(sessionsDir, { withFileTypes: true });
    } catch {
      return [];
    }
    const records = [];
    for (const file of files) {
      if (!file.isFile() || !file.name.endsWith('.json')) continue;
      try {
        const raw = await fs.readFile(path.join(sessionsDir, file.name), 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed.id === 'string') records.push(parsed);
      } catch { /* Ignore unreadable records. */ }
    }
    return records;
  }

  return {
    filePath,
    load,
    recordDeletedSession(record) {
      return edit(state => applyDeletedRecord(state, record));
    },
    async recordPurgedTrash(storage, trashId) {
      const records = await collectSessionsFromTrash(storage, trashId);
      if (!records.length) return;
      return edit(state => {
        let changed = false;
        for (const record of records) {
          if (applyDeletedRecord(state, record)) changed = true;
        }
        return changed;
      });
    },
    recordLimits(driverId, limits) {
      if (typeof driverId !== 'string' || !/^[a-z0-9_-]{1,40}$/i.test(driverId)) return Promise.resolve();
      const clean = sanitizeLimits(limits);
      if (!clean.length) return Promise.resolve();
      return edit(state => {
        state.providerLimits[driverId] = clean;
        return true;
      });
    },
  };
}

module.exports = {
  createTelemetryHistoryStore,
  inferDriver,
  extractSessionProviderTokens,
  sessionModelName,
  FILE_NAME,
};
