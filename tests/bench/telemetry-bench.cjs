// Benchmark da aba Telemetria com dados sintéticos grandes.
// Uso: node tests/bench/telemetry-bench.cjs [--projects=20] [--contexts=5] [--sessions=200] [--cache-files=6000] [--json]
// Mede: abertura da aba (tempo até o 1º dado utilizável), snapshot completo frio/quente e
// pior bloqueio do event loop (proxy de travamento da UI/main thread).
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { performance, monitorEventLoopDelay } = require('node:perf_hooks');
const { createDrivers } = require('../../electron/providers/registry.cjs');
const { createTelemetryHistoryStore } = require('../../electron/services/telemetry-history.cjs');
const { createTelemetryService, projectStorageKey } = require('../../electron/services/telemetry.cjs');

const args = Object.fromEntries(process.argv.slice(2).map(arg => {
  const [key, value = 'true'] = arg.replace(/^--/, '').split('=');
  return [key, value];
}));
const PROJECTS = Number(args.projects ?? 20);
const CONTEXTS = Number(args.contexts ?? 5);
const SESSIONS = Number(args.sessions ?? 200);
const CACHE_FILES = Number(args['cache-files'] ?? 6000);
const PROVIDERS = ['claude', 'codex', 'antigravity'];
const AGENTS = { claude: 'Claude Code', codex: 'OpenAI Codex', antigravity: 'Antigravity' };

async function mapLimit(items, limit, fn) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]);
  }));
}

function sessionRecord(projectIndex, contextIndex, sessionIndex) {
  const driver = PROVIDERS[(projectIndex + contextIndex + sessionIndex) % PROVIDERS.length];
  const hex = n => n.toString(16).padStart(4, '0');
  const total = 500 + ((sessionIndex * 37) % 9000);
  return {
    id: `${hex(projectIndex)}${hex(contextIndex)}${hex(sessionIndex)}-0000-4000-8000-000000000000`,
    driver,
    agent: AGENTS[driver],
    mode: sessionIndex % 4 === 0 ? 'background-subagent' : 'interactive',
    model: `model-${sessionIndex % 7}`,
    startedAt: new Date(1_760_000_000_000 + sessionIndex * 60_000).toISOString(),
    endedAt: new Date(1_760_000_000_000 + sessionIndex * 60_000 + 30_000).toISOString(),
    usage: { total, current: total, byProvider: { [driver]: total } },
    // Corpo realista: log/histórico dominam o tamanho do arquivo de sessão.
    transcript: 'x'.repeat(2048),
  };
}

async function build(root) {
  const userData = path.join(root, 'userData');
  const projectDirs = [];
  const jobs = [];
  const marker = path.join(root, '.built');
  const reuse = await fs.access(marker).then(() => true, () => false);
  for (let p = 0; p < PROJECTS; p += 1) {
    const projectDir = path.join(root, `Projeto${p}`);
    projectDirs.push(projectDir);
    if (reuse) continue;
    const storage = path.join(userData, 'context-memory', projectStorageKey(projectDir));
    for (let c = 0; c < CONTEXTS; c += 1) {
      const dir = path.join(storage, 'contexts', `ctx${c}`, 'sessions');
      jobs.push(async () => {
        await fs.mkdir(dir, { recursive: true });
        await Promise.all(Array.from({ length: SESSIONS }, (_, s) => {
          const record = sessionRecord(p, c, s);
          return fs.writeFile(path.join(dir, `${record.id}.json`), JSON.stringify(record));
        }));
        await fs.mkdir(path.join(storage, 'contexts', `ctx${c}`, 'handoffs'), { recursive: true });
        await fs.writeFile(path.join(storage, 'contexts', `ctx${c}`, 'handoffs', 'h.md'), 'repasse');
      });
    }
  }
  if (reuse) return { userData, projectDirs };
  const cacheDir = path.join(userData, 'Cache', 'Cache_Data');
  jobs.push(async () => {
    await fs.mkdir(cacheDir, { recursive: true });
    await Promise.all(Array.from({ length: CACHE_FILES }, (_, i) => fs.writeFile(path.join(cacheDir, `f_${i}`), Buffer.alloc(512, 1))));
  });
  await mapLimit(jobs, 8, job => job());
  await fs.writeFile(path.join(userData, 'workflows.json'), '{}');
  await fs.writeFile(marker, 'ok');
  return { userData, projectDirs };
}

function createService({ userData, root, projectDirs }) {
  const drivers = Object.fromEntries(Object.entries(createDrivers()).map(([id, driver]) => [id, {
    id: driver.id, displayName: driver.displayName, binaryName: driver.binaryName, detectBinaryPath: async () => `/bin/${id}`,
  }]));
  return createTelemetryService({
    userDataDir: userData,
    homeDir: root,
    drivers,
    sessions: new Map(),
    projectStore: () => ({ load: async () => ({ selected: projectDirs[0], projects: projectDirs.map(directory => ({ directory })) }) }),
    getProject: () => projectDirs[0],
    getProjectMemory: () => path.join(userData, 'context-memory', projectStorageKey(projectDirs[0])),
    telemetryHistory: createTelemetryHistoryStore(userData),
    getAppMetrics: () => [],
  });
}

async function timed(label, fn) {
  const histogram = monitorEventLoopDelay({ resolution: 5 });
  histogram.enable();
  const start = performance.now();
  const value = await fn();
  const elapsedMs = performance.now() - start;
  histogram.disable();
  return { label, elapsedMs: Math.round(elapsedMs), maxLoopStallMs: Math.round(histogram.max / 1e6), value };
}

(async () => {
  // --dir=<pasta> reaproveita o dataset entre execuções (antes/depois) e não o remove no final.
  const root = args.dir ? path.resolve(args.dir) : await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-telemetry-bench-'));
  await fs.mkdir(root, { recursive: true });
  try {
    const setupStart = performance.now();
    const fixture = await build(root);
    await fs.rm(path.join(fixture.userData, 'telemetry-cache.json'), { force: true }); // 1ª abertura sempre sem cache
    const totalSessions = PROJECTS * CONTEXTS * SESSIONS;
    const results = [];
    const make = () => createService({ ...fixture, root });

    // "Abrir a aba" = tempo até o primeiro snapshot utilizável na UI.
    // Serviço novo = app recém-iniciado (sem cache em memória).
    const firstService = make();
    const open = firstService.getCachedSnapshot ?? firstService.getSnapshot;
    results.push(await timed('abrir aba (1º dado, app recém-iniciado)', () => open.call(firstService)));
    results.push(await timed('abrir aba novamente (2ª abertura)', () => open.call(firstService)));

    // A varredura em background disparada pela abertura acima não pode competir com a medição seguinte.
    await firstService.warmUp?.();
    await fs.rm(path.join(fixture.userData, 'telemetry-cache.json'), { force: true });

    // Snapshot completo e exato (o que a UI acaba exibindo depois do refresh em background).
    const coldService = make();
    const complete = coldService.getSnapshot;
    results.push(await timed('snapshot completo frio', () => complete.call(coldService)));
    for (let i = 1; i <= 3; i += 1) {
      results.push(await timed(`snapshot completo quente #${i}`, () => complete.call(coldService)));
    }

    // Poll silencioso de 5s e abertura após reiniciar o app com cache persistido em disco.
    const poll = coldService.getCachedSnapshot ?? coldService.getSnapshot;
    results.push(await timed('poll silencioso (auto-refresh 5s)', () => poll.call(coldService)));
    await coldService.flushCache?.();
    const restarted = make();
    const reopen = restarted.getCachedSnapshot ?? restarted.getSnapshot;
    results.push(await timed('abrir aba após reiniciar (cache persistido)', () => reopen.call(restarted)));
    if (restarted.getCachedSnapshot) {
      const reopened = await restarted.getCachedSnapshot();
      if (reopened.totalSessionsAllProviders !== totalSessions) throw new Error(`cache persistido: ${reopened.totalSessionsAllProviders} != ${totalSessions}`);
    }

    // Integridade: o valor final tem de ser idêntico independentemente do caminho.
    const finalSnapshot = await complete.call(coldService);
    const tokens = finalSnapshot.totalTokensAllProviders;
    const sessionsCount = finalSnapshot.totalSessionsAllProviders;
    if (sessionsCount !== totalSessions) throw new Error(`sessões contabilizadas ${sessionsCount} != ${totalSessions}`);

    const rows = results.map(({ label, elapsedMs, maxLoopStallMs }) => ({ etapa: label, 'tempo (ms)': elapsedMs, 'maior bloqueio do loop (ms)': maxLoopStallMs }));
    if (args.json) {
      process.stdout.write(JSON.stringify({ projects: PROJECTS, contexts: CONTEXTS, sessionsPerContext: SESSIONS, totalSessions, cacheFiles: CACHE_FILES, tokens, rows }) + '\n');
    } else {
      process.stdout.write(`Dataset: ${totalSessions} sessões (${PROJECTS} projetos × ${CONTEXTS} contextos × ${SESSIONS}), ${CACHE_FILES} arquivos de cache, setup ${Math.round(performance.now() - setupStart)} ms\n`);
      console.table(rows);
    }
  } finally {
    if (!args.dir) await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
})().catch(error => { console.error(error); process.exit(1); });
