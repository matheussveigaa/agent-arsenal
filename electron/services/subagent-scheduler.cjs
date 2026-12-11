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
  const relative = path.relative(directory, item);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

async function subagentResources(directory, scope) {
  const root = await fs.realpath(directory);
  if (!scope) return { read: [], write: [root] };
  const [read, write] = await Promise.all([
    Promise.all(scope.read.map(item => resolvePath(root, item))),
    Promise.all(scope.write.map(item => resolvePath(root, item))),
  ]);
  return { read, write };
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

function createSubagentScheduler(limit = 3) {
  const active = new Set();
  const pending = new Set();

  function admit() {
    const waiting = [];
    for (const entry of pending) {
      if (active.size >= limit || !entry.resources) break;
      const blocked = [...active, ...waiting].some(other => conflicts(entry.resources, other.resources));
      if (blocked) {
        waiting.push(entry);
        continue;
      }
      pending.delete(entry);
      entry.signal?.removeEventListener('abort', entry.cancel);
      active.add(entry);
      entry.resolve(() => { if (active.delete(entry)) admit(); });
    }
  }

  return {
    acquire({ resources, signal = undefined, onWait = undefined }) {
      return new Promise((resolve, reject) => {
        if (signal?.aborted) {
          void Promise.resolve(resources).catch(() => {});
          return reject(signal.reason);
        }
        const entry = { resources: undefined, resolve, signal, cancel() {
          if (!pending.delete(entry)) return;
          reject(signal.reason);
          admit();
        } };
        pending.add(entry);
        signal?.addEventListener('abort', entry.cancel, { once: true });
        Promise.resolve(resources).then(resolved => {
          if (!pending.has(entry)) return;
          entry.resources = resolved;
          admit();
          if (pending.has(entry)) onWait?.();
        }).catch(error => {
          if (!pending.delete(entry)) return;
          signal?.removeEventListener('abort', entry.cancel);
          reject(error);
          admit();
        });
      });
    },
  };
}

module.exports = { createSubagentScheduler, normalizeSubagentScope, subagentResources, subagentScopePrompt };
