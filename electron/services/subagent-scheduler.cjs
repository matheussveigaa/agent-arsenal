const fs = require('node:fs/promises');
const path = require('node:path');

function normalizeSubagentScope(scope = undefined) {
  if (scope === undefined) return undefined;
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)
    || Object.keys(scope).some(key => key !== 'read' && key !== 'write')) {
    throw new Error('Informe o escopo do subagente com caminhos de leitura e escrita.');
  }
  const read = normalizePaths(scope.read);
  const write = normalizePaths(scope.write);
  if (read.length + write.length > 32) throw new Error('O escopo pode ter até 32 caminhos.');
  return read.length || write.length ? { read, write } : undefined;
}

function normalizePaths(values) {
  if (values === undefined) return [];
  if (!Array.isArray(values)) throw new Error('Informe os caminhos do escopo em uma lista.');
  const paths = new Set();
  for (const value of values) {
    if (typeof value !== 'string' || value.length > 240 || /[\x00-\x1f\x7f:*?"<>|]/.test(value)) {
      throw new Error('Use caminhos relativos de até 240 caracteres, sem curingas.');
    }
    const text = value.trim().replace(/\\/g, '/');
    if (!text) continue;
    const parts = text.split('/').filter(part => part && part !== '.');
    if (text.startsWith('/') || parts.some(part => /[. ]$/.test(part))) {
      throw new Error('Os caminhos do escopo devem ficar dentro da pasta de trabalho.');
    }
    paths.add(parts.join('/') || '.');
  }
  return [...paths];
}

async function resolvePath(root, relative) {
  let candidate = path.resolve(root, relative);
  const missing = [];
  while (true) {
    const actual = await fs.realpath(candidate).catch(async error => {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      const entry = await fs.lstat(candidate).catch(statError => {
        if (statError.code !== 'ENOENT' && statError.code !== 'ENOTDIR') throw statError;
        return undefined;
      });
      if (entry?.isSymbolicLink()) throw new Error('O escopo contém um link sem destino acessível.');
    });
    if (actual) {
      if (!contains(root, actual)) throw new Error('Um link no escopo aponta para fora da pasta de trabalho.');
      return path.join(actual, ...missing.reverse());
    }
    if (candidate === root) throw new Error('A pasta de trabalho do subagente não está disponível.');
    missing.push(path.basename(candidate));
    candidate = path.dirname(candidate);
  }
}

function contains(directory, item) {
  const left = process.platform === 'win32' ? directory.toLowerCase() : directory;
  const right = process.platform === 'win32' ? item.toLowerCase() : item;
  const relative = path.relative(left, right);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

async function subagentResources(directory, scope, { readOnly = false } = {}) {
  const root = await fs.realpath(directory);
  if (!scope) return readOnly ? { read: [root], write: [] } : { read: [], write: [root], isRootWrite: true };
  const [read, write] = await Promise.all([
    Promise.all(scope.read.map(item => resolvePath(root, item))),
    Promise.all(scope.write.map(item => resolvePath(root, item))),
  ]);
  const isRootWrite = write.some(item => contains(item, root));
  return { read, write, ...(isRootWrite ? { isRootWrite: true } : {}) };
}

function subagentScopePrompt(scope) {
  if (!scope) return '';
  return 'Escopo do subagente. Interprete os caminhos em relação à pasta de trabalho. '
    + 'Mantenha as leituras e alterações nos caminhos declarados. Os caminhos de escrita também podem ser lidos. '
    + 'Se a tarefa exigir ampliar o escopo, relate a necessidade ao orquestrador.\n'
    + JSON.stringify({ leitura: scope.read, escrita: scope.write });
}

function conflicts(left, right) {
  const overlap = (a, b) => a.some(item => b.some(other => contains(item, other) || contains(other, item)));
  return overlap(left.write, right.write) || overlap(left.write, right.read) || overlap(right.write, left.read);
}

const MAX_ROOT_WRITE_BYPASSES = 3;

function entrySummary(entry) {
  return {
    id: entry.meta?.id ?? null,
    parentId: entry.meta?.parentId ?? null,
    task: typeof entry.meta?.task === 'string' ? entry.meta.task.slice(0, 200) : '',
    driver: entry.meta?.driver ?? null,
    scope: entry.meta?.scope ?? null,
    startedAt: entry.startedAt ?? null,
  };
}

function createSubagentScheduler(limit = 3, { onChange = undefined } = {}) {
  const active = new Set();
  const pending = new Set();

  function notifyChange() {
    try { onChange?.(); } catch (error) { console.warn('Subagent scheduler onChange:', error?.message || error); }
  }

  function releaseEntry(entry) {
    if (!active.delete(entry)) return false;
    admit();
    notifyChange();
    return true;
  }

  function admit() {
    const waiting = [];
    let changed = false;
    for (const entry of pending) {
      if (!entry.resources) break;
      if (active.size >= limit) {
        entry.waitReason = 'slot_limit';
        entry.blockedBy = [...active].map(entrySummary);
        waiting.push(entry);
        continue;
      }
      const activeBlockers = [...active].filter(other => conflicts(entry.resources, other.resources));
      if (activeBlockers.length) {
        entry.waitReason = 'scope_conflict';
        entry.blockedBy = activeBlockers.map(entrySummary);
        waiting.push(entry);
        continue;
      }
      const waitingBlockers = waiting.filter(other => {
        if (!conflicts(entry.resources, other.resources)) return false;
        if (other.resources?.isRootWrite && other.bypassedCount < MAX_ROOT_WRITE_BYPASSES) return false;
        return true;
      });
      if (waitingBlockers.length) {
        entry.waitReason = 'scope_conflict';
        entry.blockedBy = waitingBlockers.map(entrySummary);
        waiting.push(entry);
        continue;
      }
      for (const other of waiting) {
        if (other.resources?.isRootWrite && conflicts(entry.resources, other.resources)) {
          other.bypassedCount += 1;
        }
      }
      pending.delete(entry);
      entry.signal?.removeEventListener('abort', entry.onAbort);
      entry.waitReason = undefined;
      entry.blockedBy = [];
      entry.startedAt = new Date().toISOString();
      active.add(entry);
      changed = true;
      entry.resolve(() => { releaseEntry(entry); });
    }
    if (changed) notifyChange();
  }

  function waitInfo(entry) {
    const position = [...pending].indexOf(entry) + 1;
    return {
      id: entry.meta?.id ?? null,
      parentId: entry.meta?.parentId ?? null,
      task: typeof entry.meta?.task === 'string' ? entry.meta.task.slice(0, 500) : '',
      driver: entry.meta?.driver ?? null,
      model: entry.meta?.model ?? null,
      effort: entry.meta?.effort ?? null,
      scope: entry.meta?.scope ?? null,
      project: entry.meta?.project ?? null,
      contextId: entry.meta?.contextId ?? null,
      enqueuedAt: entry.enqueuedAt,
      position,
      waitReason: entry.waitReason ?? (active.size >= limit ? 'slot_limit' : 'scope_conflict'),
      blockedBy: entry.blockedBy ?? [],
    };
  }

  return {
    acquire({ resources, signal = undefined, onWait = undefined, meta = undefined }) {
      return new Promise((resolve, reject) => {
        if (signal?.aborted) {
          void Promise.resolve(resources).catch(() => {});
          return reject(signal.reason);
        }
        const entry = {
          meta,
          resources: undefined,
          resolve,
          reject,
          signal,
          enqueuedAt: new Date().toISOString(),
          startedAt: undefined,
          waitReason: undefined,
          blockedBy: [],
          bypassedCount: 0,
          cancel(reason) {
            if (!pending.delete(entry)) return false;
            entry.signal?.removeEventListener('abort', entry.onAbort);
            reject(reason instanceof Error ? reason : (entry.signal?.reason ?? new Error('Subagente cancelado na fila.')));
            admit();
            notifyChange();
            return true;
          },
          onAbort() {
            entry.cancel(entry.signal?.reason);
          },
        };
        pending.add(entry);
        signal?.addEventListener('abort', entry.onAbort, { once: true });
        Promise.resolve(resources).then(resolved => {
          if (!pending.has(entry)) return;
          entry.resources = resolved;
          admit();
          if (pending.has(entry)) {
            notifyChange();
            onWait?.(waitInfo(entry));
          }
        }).catch(error => {
          if (!pending.delete(entry)) return;
          signal?.removeEventListener('abort', entry.onAbort);
          reject(error);
          admit();
          notifyChange();
        });
      });
    },
    cancel(id, reason = new Error('Subagente cancelado na fila.')) {
      if (!id) return false;
      for (const entry of pending) {
        if (entry.meta?.id === id) {
          return entry.cancel(reason);
        }
      }
      return false;
    },
    releaseById(id) {
      if (!id) return false;
      for (const entry of active) {
        if (entry.meta?.id === id) {
          return releaseEntry(entry);
        }
      }
      return false;
    },
    inspect({ parentId = undefined } = {}) {
      const allPending = [...pending].map(waitInfo);
      const allActive = [...active].map(entrySummary);
      return {
        limit,
        activeCount: active.size,
        pendingCount: pending.size,
        active: parentId ? allActive.filter(item => item.parentId === parentId) : allActive,
        pending: parentId ? allPending.filter(item => item.parentId === parentId) : allPending,
      };
    },
  };
}

module.exports = { createSubagentScheduler, normalizeSubagentScope, subagentResources, subagentScopePrompt };
