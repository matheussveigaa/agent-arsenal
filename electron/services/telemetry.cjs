const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { tokenCount, mergeLimits } = require('../providers/usage.cjs');
const {
  inferDriver,
  extractSessionProviderTokens,
  sessionModelName,
  FILE_NAME: TELEMETRY_HISTORY_FILE,
} = require('./telemetry-history.cjs');

const execFileAsync = promisify(execFile);

function projectStorageKey(directory) {
  const identity = process.platform === 'win32' ? directory.toLowerCase() : directory;
  return createHash('sha256').update(identity).digest('hex');
}

function isPathInside(parentDir, targetPath) {
  const normalizedParent = path.resolve(parentDir);
  const normalizedTarget = path.resolve(targetPath);
  const left = process.platform === 'win32' ? normalizedParent.toLowerCase() : normalizedParent;
  const right = process.platform === 'win32' ? normalizedTarget.toLowerCase() : normalizedTarget;
  const relative = path.relative(left, right);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

async function safeLstat(targetPath) {
  try {
    return await fs.lstat(targetPath);
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) return null;
    throw error;
  }
}

async function safeReaddir(directory) {
  try {
    return await fs.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) return [];
    throw error;
  }
}

async function measurePath(targetPath) {
  const stat = await safeLstat(targetPath);
  if (!stat) return { exists: false, kind: 'directory', sizeBytes: 0, fileCount: 0 };
  if (stat.isSymbolicLink()) return { exists: true, kind: 'file', sizeBytes: stat.size, fileCount: 1 };
  if (stat.isFile()) return { exists: true, kind: 'file', sizeBytes: stat.size, fileCount: 1 };
  if (!stat.isDirectory()) return { exists: true, kind: 'file', sizeBytes: 0, fileCount: 0 };

  let sizeBytes = 0;
  let fileCount = 0;
  const stack = [targetPath];
  while (stack.length) {
    const current = stack.pop();
    const entries = await safeReaddir(current);
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        const info = await safeLstat(full);
        if (info?.isFile()) {
          sizeBytes += info.size;
          fileCount += 1;
        }
      }
    }
  }
  return { exists: true, kind: 'directory', sizeBytes, fileCount };
}

async function defaultGetProcessMemoryByPids(pids) {
  const unique = [...new Set(pids.filter(pid => Number.isInteger(pid) && pid > 0))];
  const result = new Map();
  if (!unique.length) return result;

  if (process.platform === 'linux') {
    await Promise.all(unique.map(async pid => {
      try {
        const status = await fs.readFile(`/proc/${pid}/status`, 'utf8');
        const match = status.match(/^VmRSS:\s+(\d+)\s+kB/m);
        if (match) result.set(pid, Number(match[1]) * 1024);
      } catch { /* Process may have exited. */ }
    }));
    return result;
  }

  if (process.platform === 'win32') {
    try {
      const wanted = new Set(unique);
      const { stdout } = await execFileAsync('tasklist', ['/FO', 'CSV', '/NH'], {
        windowsHide: true,
        timeout: 2500,
        maxBuffer: 4 * 1024 * 1024,
      });
      for (const line of stdout.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const fields = [...line.matchAll(/"([^"]*)"/g)].map(match => match[1]);
        if (fields.length < 5) continue;
        const pid = Number(fields[1]);
        if (!wanted.has(pid)) continue;
        const digits = fields[4].replace(/[^\d]/g, '');
        if (digits) result.set(pid, Number(digits) * 1024);
      }
    } catch { /* Ignore tasklist unavailability. */ }
    return result;
  }

  return result;
}

function estimateSessionBufferBytes(session) {
  let bytes = 0;
  if (typeof session.log === 'string') bytes += Buffer.byteLength(session.log, 'utf8');
  if (typeof session.output === 'string') bytes += Buffer.byteLength(session.output, 'utf8');
  if (session.conversation && typeof session.conversation.history === 'function') {
    try {
      const history = session.conversation.history();
      for (const item of history) {
        if (typeof item?.text === 'string') bytes += Buffer.byteLength(item.text, 'utf8');
        if (typeof item?.summary === 'string') bytes += Buffer.byteLength(item.summary, 'utf8');
        if (Array.isArray(item?.images)) {
          for (const image of item.images) {
            if (typeof image === 'string') bytes += Buffer.byteLength(image, 'utf8');
          }
        }
      }
    } catch { /* Ignore estimation failure. */ }
  }
  return bytes;
}

function extractSessionPids(session) {
  if (!session?.pty || session.exited) return [];
  if (typeof session.pty.getPids === 'function') {
    return session.pty.getPids().filter(pid => Number.isInteger(pid) && pid > 0);
  }
  if (Number.isInteger(session.pty.pid) && session.pty.pid > 0) return [session.pty.pid];
  return [];
}

async function readJsonRecordsFromDir(sessionsDir) {
  const entries = await safeReaddir(sessionsDir);
  const records = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    if (entry.name.endsWith('.chat.json') || entry.name.endsWith('.workflow.json')) continue;
    try {
      const raw = await fs.readFile(path.join(sessionsDir, entry.name), 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.id === 'string') records.push(parsed);
    } catch { /* Ignore malformed or transient files. */ }
  }
  return records;
}

function createTelemetryService(deps) {
  const {
    userDataDir,
    homeDir = os.homedir(),
    drivers = {},
    sessions = new Map(),
    projectStore,
    getProject = () => null,
    getProjectMemory = () => null,
    telemetryHistory,
    getAppMetrics = () => [],
    getSystemMemory = () => ({
      totalBytes: os.totalmem(),
      freeBytes: os.freemem(),
      cpuCount: os.cpus().length,
      uptimeSeconds: process.uptime(),
      nodeMemory: process.memoryUsage(),
    }),
    getProcessMemoryByPids = defaultGetProcessMemoryByPids,
    probeProviderLimits,
    now = Date.now,
  } = deps;

  const contextMemoryDir = path.join(userDataDir, 'context-memory');
  const personalSkillsDir = path.join(homeDir, '.agent-arsenal', 'skills');

  const knownLocations = [
    {
      id: 'user-data',
      label: 'Pasta de configurações do app',
      description: 'Diretório raiz onde o Agent Arsenal salva configurações, memórias, aprovações e cache.',
      path: userDataDir,
      expectedKind: 'directory',
    },
    {
      id: 'context-memory',
      label: 'Pasta de memórias e sessões',
      description: 'Notas de projeto, contextos, histórico de conversas, logs de sessão e repasses.',
      path: contextMemoryDir,
      expectedKind: 'directory',
    },
    {
      id: 'projects',
      label: 'Catálogo de projetos',
      description: 'Lista de projetos adicionados, seleção atual e abas ocultas.',
      path: path.join(userDataDir, 'projects.json'),
      expectedKind: 'file',
    },
    {
      id: 'workflows',
      label: 'Workflows salvos',
      description: 'Definições dos fluxos de automação configurados no aplicativo.',
      path: path.join(userDataDir, 'workflows.json'),
      expectedKind: 'file',
    },
    {
      id: 'telegram',
      label: 'Configuração do Telegram',
      description: 'Token protegido, usuários pareados e vínculos de tópicos do bot.',
      path: path.join(userDataDir, 'telegram.json'),
      expectedKind: 'file',
    },
    {
      id: 'command-approvals',
      label: 'Aprovações de comandos',
      description: 'Assinaturas dos comandos aprovados permanentemente por provedor.',
      path: path.join(userDataDir, 'command-approvals-v1'),
      expectedKind: 'directory',
    },
    {
      id: 'github-skills',
      label: 'Skills importadas do GitHub',
      description: 'Repositórios de skills clonados/importados pelo aplicativo.',
      path: path.join(userDataDir, 'github-skills'),
      expectedKind: 'directory',
    },
    {
      id: 'telemetry-history',
      label: 'Histórico de telemetria',
      description: 'Consumo preservado de sessões excluídas e última leitura de limites dos provedores.',
      path: path.join(userDataDir, TELEMETRY_HISTORY_FILE),
      expectedKind: 'file',
    },
    {
      id: 'personal-skills',
      label: 'Skills pessoais globais',
      description: 'Pasta pessoal monitorada pelo aplicativo para skills globais customizadas.',
      path: personalSkillsDir,
      expectedKind: 'directory',
    },
  ];

  const knownUserDataNames = new Set([
    'context-memory',
    'projects.json',
    'workflows.json',
    'telegram.json',
    'command-approvals-v1',
    'github-skills',
    TELEMETRY_HISTORY_FILE,
  ]);

  function isAllowedPath(targetPath) {
    if (typeof targetPath !== 'string' || !targetPath.trim()) return false;
    return isPathInside(userDataDir, targetPath) || isPathInside(personalSkillsDir, targetPath);
  }

  async function collectMemory() {
    const collectedAt = now();
    const sys = getSystemMemory();
    const rawMetrics = (() => {
      try { return getAppMetrics() ?? []; } catch { return []; }
    })();

    const processes = rawMetrics.map(item => {
      const memoryBytes = Math.round((item?.memory?.workingSetSize ?? 0) * 1024);
      const peakMemoryBytes = item?.memory?.peakWorkingSetSize !== undefined
        ? Math.round(item.memory.peakWorkingSetSize * 1024) : undefined;
      const privateBytes = item?.memory?.privateBytes !== undefined
        ? Math.round(item.memory.privateBytes * 1024) : undefined;
      return {
        pid: item?.pid ?? 0,
        type: String(item?.type ?? 'Unknown'),
        name: item?.name || item?.serviceName || undefined,
        memoryBytes,
        peakMemoryBytes,
        privateBytes,
        cpuPercent: Number(((item?.cpu?.percentCPUUsage ?? 0)).toFixed(1)),
      };
    }).sort((a, b) => b.memoryBytes - a.memoryBytes);

    const appTotalBytes = processes.length
      ? processes.reduce((sum, item) => sum + item.memoryBytes, 0)
      : (sys.nodeMemory?.rss ?? 0);

    const liveEntries = [...sessions.entries()].filter(([, session]) => session && !session.exited);
    const allChildPids = liveEntries.flatMap(([, session]) => extractSessionPids(session));
    const childMemoryMap = await getProcessMemoryByPids(allChildPids);

    const activeSessions = liveEntries.map(([id, session]) => {
      const pids = extractSessionPids(session);
      const known = pids.map(pid => childMemoryMap.get(pid)).filter(value => typeof value === 'number');
      const childMemoryBytes = known.length ? known.reduce((sum, value) => sum + value, 0) : null;
      const running = session.mode === 'background-subagent'
        ? !session.exited
        : session.handoffQueue
          ? Boolean(session.pty?.state?.().running)
          : !session.exited;
      const tokens = tokenCount(session.usage?.total) ?? tokenCount(session.usage?.current) ?? tokenCount(session.usage?.nativeTotal) ?? 0;
      return {
        id,
        driver: session.driver ?? 'unknown',
        providerName: session.name ?? drivers[session.driver]?.displayName ?? session.driver ?? 'Agente',
        mode: session.mode ?? 'interactive',
        integrated: Boolean(session.handoffQueue),
        project: session.directory ?? '',
        contextId: session.contextId ?? 'geral',
        task: session.title || session.task || '',
        running,
        bufferBytes: estimateSessionBufferBytes(session),
        childPids: pids,
        childMemoryBytes,
        tokens,
      };
    });

    const childProcessesBytes = [...childMemoryMap.values()].reduce((sum, value) => sum + value, 0);
    const combinedAppBytes = appTotalBytes + childProcessesBytes;
    const systemTotalBytes = sys.totalBytes || 0;
    const systemFreeBytes = sys.freeBytes || 0;
    const systemUsedBytes = Math.max(0, systemTotalBytes - systemFreeBytes);
    const appSharePercent = systemTotalBytes > 0 ? Number(((combinedAppBytes / systemTotalBytes) * 100).toFixed(2)) : 0;

    return {
      collectedAt,
      appTotalBytes,
      childProcessesBytes,
      combinedAppBytes,
      mainHeapUsedBytes: sys.nodeMemory?.heapUsed ?? 0,
      mainHeapTotalBytes: sys.nodeMemory?.heapTotal ?? 0,
      mainRssBytes: sys.nodeMemory?.rss ?? 0,
      systemTotalBytes,
      systemFreeBytes,
      systemUsedBytes,
      appSharePercent,
      cpuCount: sys.cpuCount ?? 0,
      uptimeSeconds: Math.floor(sys.uptimeSeconds ?? 0),
      processes,
      activeSessions,
    };
  }

  async function collectStorageAndSessions() {
    const savedProjects = await projectStore().load().catch(() => ({ selected: null, projects: [] }));
    const currentProject = getProject();
    const currentProjectMemory = getProjectMemory();

    const hashToProject = new Map();
    for (const item of savedProjects.projects ?? []) {
      if (typeof item?.directory === 'string') {
        hashToProject.set(projectStorageKey(item.directory), item.directory);
      }
    }
    if (currentProject) {
      hashToProject.set(projectStorageKey(currentProject), currentProject);
    }

    // Measure individual known locations
    const measuredLocations = await Promise.all(knownLocations.map(async loc => {
      const stats = await measurePath(loc.path);
      return {
        id: loc.id,
        label: loc.label,
        description: loc.description,
        path: loc.path,
        kind: stats.exists ? stats.kind : loc.expectedKind,
        exists: stats.exists,
        sizeBytes: stats.sizeBytes,
        fileCount: stats.fileCount,
        openable: stats.exists,
      };
    }));

    const locationById = new Map(measuredLocations.map(item => [item.id, item]));

    // Measure Electron/Chromium cache & other runtime entries in userData
    let electronCacheBytes = 0;
    let electronCacheFiles = 0;
    const userDataEntries = await safeReaddir(userDataDir);
    for (const entry of userDataEntries) {
      if (knownUserDataNames.has(entry.name)) continue;
      const stats = await measurePath(path.join(userDataDir, entry.name));
      electronCacheBytes += stats.sizeBytes;
      electronCacheFiles += stats.fileCount;
    }

    const contextMemoryBytes = locationById.get('context-memory')?.sizeBytes ?? 0;
    const githubSkillsBytes = locationById.get('github-skills')?.sizeBytes ?? 0;
    const personalSkillsBytes = locationById.get('personal-skills')?.sizeBytes ?? 0;
    const appConfigBytes = ['projects', 'workflows', 'telegram', 'command-approvals', 'telemetry-history']
      .reduce((sum, id) => sum + (locationById.get(id)?.sizeBytes ?? 0), 0);

    const userDataStats = locationById.get('user-data');
    const totalUserDataBytes = userDataStats?.sizeBytes ?? (contextMemoryBytes + githubSkillsBytes + appConfigBytes + electronCacheBytes);
    const totalUserDataFiles = userDataStats?.fileCount ?? 0;

    // Scan each project folder inside context-memory/
    const projectFolders = (await safeReaddir(contextMemoryDir)).filter(entry => entry.isDirectory());
    const diskSessions = [];
    const projects = [];

    for (const folder of projectFolders) {
      const storageKey = folder.name;
      const storagePath = path.join(contextMemoryDir, storageKey);
      const projectPath = hashToProject.get(storageKey) ?? null;
      const projectName = projectPath ? (path.basename(projectPath) || projectPath) : `Projeto removido (${storageKey.slice(0, 8)})`;
      const isSelected = Boolean(
        (currentProjectMemory && path.resolve(currentProjectMemory) === path.resolve(storagePath))
        || (currentProject && projectPath && projectStorageKey(currentProject) === storageKey),
      );

      const folderStats = await measurePath(storagePath);
      const contextsRoot = path.join(storagePath, 'contexts');
      const contextFolders = (await safeReaddir(contextsRoot)).filter(entry => entry.isDirectory());

      let sessionsCount = 0;
      let handoffsCount = 0;

      for (const ctxFolder of contextFolders) {
        const ctxPath = path.join(contextsRoot, ctxFolder.name);
        const records = await readJsonRecordsFromDir(path.join(ctxPath, 'sessions'));
        sessionsCount += records.length;
        for (const record of records) {
          diskSessions.push({
            record,
            storageKey,
            projectName,
            projectPath,
            inTrash: false,
          });
        }
        const handoffEntries = await safeReaddir(path.join(ctxPath, 'handoffs'));
        handoffsCount += handoffEntries.filter(entry => entry.isFile() && entry.name.endsWith('.md')).length;
      }

      // Scan trash (not yet purged)
      const trashRoot = path.join(storagePath, 'trash');
      const trashStats = await measurePath(trashRoot);
      const trashEntries = (await safeReaddir(trashRoot)).filter(entry => entry.isDirectory());
      for (const trashFolder of trashEntries) {
        const trashSessions = await readJsonRecordsFromDir(path.join(trashRoot, trashFolder.name, 'payload', 'sessions'));
        for (const record of trashSessions) {
          diskSessions.push({
            record,
            storageKey,
            projectName,
            projectPath,
            inTrash: true,
          });
        }
      }

      projects.push({
        storageKey,
        projectName,
        projectPath,
        storagePath,
        isSelected,
        isCataloged: Boolean(projectPath && (savedProjects.projects ?? []).some(item => projectStorageKey(item.directory) === storageKey)),
        sizeBytes: folderStats.sizeBytes,
        fileCount: folderStats.fileCount,
        contextsCount: contextFolders.length,
        sessionsCount,
        handoffsCount,
        trashSizeBytes: trashStats.sizeBytes,
        trashCount: trashEntries.length,
      });
    }

    projects.sort((a, b) => Number(b.isSelected) - Number(a.isSelected) || b.sizeBytes - a.sizeBytes || a.projectName.localeCompare(b.projectName, 'pt-BR'));

    // Add virtual entry for Electron cache if non-empty
    const locations = [...measuredLocations];
    if (electronCacheBytes > 0 || electronCacheFiles > 0) {
      locations.push({
        id: 'electron-cache',
        label: 'Cache e dados do Electron/Chromium',
        description: 'Cache interno do navegador embutido, Local Storage e arquivos temporários do runtime.',
        path: userDataDir,
        kind: 'directory',
        exists: true,
        sizeBytes: electronCacheBytes,
        fileCount: electronCacheFiles,
        openable: true,
      });
    }

    return {
      disk: {
        userDataPath: userDataDir,
        contextMemoryPath: contextMemoryDir,
        currentProjectPath: currentProject,
        currentProjectMemoryPath: currentProjectMemory,
        personalSkillsPath: personalSkillsDir,
        totalUserDataBytes,
        totalUserDataFiles,
        contextMemoryBytes,
        appConfigBytes,
        githubSkillsBytes,
        electronCacheBytes,
        personalSkillsBytes,
        locations,
        projects,
      },
      diskSessions,
      hashToProject,
    };
  }

  async function collectProviders(diskSessions) {
    const history = telemetryHistory ? await telemetryHistory.load() : { archivedByProvider: {}, providerLimits: {} };

    // Detect available binaries for all registered drivers in parallel
    const driverList = Object.values(drivers);
    const detected = await Promise.all(driverList.map(async driver => {
      let binaryPath = null;
      try { binaryPath = await driver.detectBinaryPath(); } catch { binaryPath = null; }
      return { driver, binaryPath };
    }));

    const providerMap = new Map();
    const ensureBucket = (id, meta = {}) => {
      if (!providerMap.has(id)) {
        providerMap.set(id, {
          id,
          displayName: meta.displayName ?? id,
          cli: meta.cli ?? id,
          available: Boolean(meta.binaryPath),
          binaryPath: meta.binaryPath ?? null,
          totalTokens: 0,
          activeTokens: 0,
          archivedTokens: 0,
          totalSessions: 0,
          activeSessions: 0,
          orchestratorSessions: 0,
          subagentSessions: 0,
          lastUsedAt: null,
          modelsMap: new Map(),
          projectsMap: new Map(),
          limits: history.providerLimits?.[id] ? [...history.providerLimits[id]] : [],
          canProbeLimits: id === 'claude' || id === 'codex' || id === 'antigravity',
          limitQueryFailed: failedProbes.has(id),
        });
      }
      return providerMap.get(id);
    };

    for (const { driver, binaryPath } of detected) {
      ensureBucket(driver.id, { displayName: driver.displayName, cli: driver.binaryName ?? driver.cli ?? driver.id, binaryPath });
    }

    // Seed archived (deleted/purged) historical usage
    for (const [driverId, archived] of Object.entries(history.archivedByProvider ?? {})) {
      const bucket = ensureBucket(driverId);
      bucket.totalTokens += archived.tokens ?? 0;
      bucket.archivedTokens += archived.tokens ?? 0;
      bucket.totalSessions += archived.sessions ?? 0;
      bucket.orchestratorSessions += archived.orchestrators ?? 0;
      bucket.subagentSessions += archived.subagents ?? 0;
      if (archived.lastUsedAt && (!bucket.lastUsedAt || archived.lastUsedAt > bucket.lastUsedAt)) {
        bucket.lastUsedAt = archived.lastUsedAt;
      }
      for (const [model, stats] of Object.entries(archived.byModel ?? {})) {
        const entry = bucket.modelsMap.get(model) ?? { model, tokens: 0, sessions: 0 };
        entry.tokens += stats.tokens ?? 0;
        entry.sessions += stats.sessions ?? 0;
        bucket.modelsMap.set(model, entry);
      }
    }

    // Index live sessions by id so real-time in-memory usage overrides disk snapshots
    const liveById = new Map();
    for (const [id, session] of sessions.entries()) {
      if (!session || session.discarded) continue;
      liveById.set(id, session);
      if (session.driver && Array.isArray(session.limits) && session.limits.length) {
        const bucket = ensureBucket(session.driver, { displayName: session.name });
        bucket.limits = mergeLimits(bucket.limits, session.limits, false);
      }
    }

    const seenSessionIds = new Set();

    function applySessionData({ id, record, liveSession, storageKey, projectName, projectPath }) {
      const effectiveRecord = liveSession ? {
        ...record,
        id,
        driver: liveSession.driver ?? record?.driver,
        agent: liveSession.name ?? record?.agent,
        mode: liveSession.mode ?? record?.mode,
        usage: liveSession.usage ?? record?.usage,
        startedAt: record?.startedAt,
        endedAt: record?.endedAt,
      } : record;

      const primaryDriver = inferDriver(effectiveRecord);
      const providerTokens = extractSessionProviderTokens(effectiveRecord);
      const driversInSession = new Set(Object.keys(providerTokens));
      if (primaryDriver) driversInSession.add(primaryDriver);
      if (!driversInSession.size) return;

      const isActive = Boolean(liveSession && !liveSession.exited);
      const isSubagent = effectiveRecord.mode === 'background-subagent';
      const model = sessionModelName(effectiveRecord);
      const timestamp = isActive
        ? new Date(now()).toISOString()
        : (typeof effectiveRecord.endedAt === 'string' ? effectiveRecord.endedAt
          : typeof effectiveRecord.startedAt === 'string' ? effectiveRecord.startedAt : null);

      for (const driverId of driversInSession) {
        const bucket = ensureBucket(driverId);
        const tokens = providerTokens[driverId] ?? 0;
        bucket.totalTokens += tokens;
        if (isActive) bucket.activeTokens += tokens;

        const countsSession = driverId === primaryDriver || (!primaryDriver && tokens > 0);
        if (countsSession) {
          bucket.totalSessions += 1;
          if (isActive) bucket.activeSessions += 1;
          if (isSubagent) bucket.subagentSessions += 1;
          else bucket.orchestratorSessions += 1;
        }

        if (timestamp && (!bucket.lastUsedAt || timestamp > bucket.lastUsedAt)) {
          bucket.lastUsedAt = timestamp;
        }

        if (countsSession || tokens > 0) {
          const modelKey = countsSession ? model : 'Padrão';
          const modelEntry = bucket.modelsMap.get(modelKey) ?? { model: modelKey, tokens: 0, sessions: 0 };
          modelEntry.tokens += tokens;
          if (countsSession) modelEntry.sessions += 1;
          bucket.modelsMap.set(modelKey, modelEntry);
        }

        if (storageKey) {
          const projectEntry = bucket.projectsMap.get(storageKey) ?? {
            projectKey: storageKey,
            projectName,
            projectPath,
            tokens: 0,
            sessions: 0,
          };
          projectEntry.tokens += tokens;
          if (countsSession) projectEntry.sessions += 1;
          bucket.projectsMap.set(storageKey, projectEntry);
        }
      }
    }

    for (const item of diskSessions) {
      const id = item.record.id;
      seenSessionIds.add(id);
      applySessionData({
        id,
        record: item.record,
        liveSession: liveById.get(id),
        storageKey: item.storageKey,
        projectName: item.projectName,
        projectPath: item.projectPath,
      });
    }

    // Any brand-new live session not yet seen in disk scan
    for (const [id, liveSession] of liveById.entries()) {
      if (seenSessionIds.has(id)) continue;
      const projectPath = liveSession.directory ?? null;
      const storageKey = projectPath ? projectStorageKey(projectPath) : 'active';
      const projectName = projectPath ? (path.basename(projectPath) || projectPath) : 'Sessão ativa';
      applySessionData({
        id,
        record: { id, driver: liveSession.driver, agent: liveSession.name, mode: liveSession.mode, usage: liveSession.usage },
        liveSession,
        storageKey,
        projectName,
        projectPath,
      });
    }

    const providers = [...providerMap.values()].map(({ modelsMap, projectsMap, ...rest }) => ({
      ...rest,
      models: [...modelsMap.values()].sort((a, b) => b.tokens - a.tokens || b.sessions - a.sessions || a.model.localeCompare(b.model)),
      byProject: [...projectsMap.values()].sort((a, b) => b.tokens - a.tokens || b.sessions - a.sessions || a.projectName.localeCompare(b.projectName, 'pt-BR')),
    }));

    const totalTokensAllProviders = providers.reduce((sum, item) => sum + item.totalTokens, 0);
    const totalSessionsAllProviders = providers.reduce((sum, item) => sum + item.totalSessions, 0);

    return { providers, totalTokensAllProviders, totalSessionsAllProviders };
  }

  async function getSnapshot() {
    const [memory, storage] = await Promise.all([
      collectMemory(),
      collectStorageAndSessions(),
    ]);
    const { providers, totalTokensAllProviders, totalSessionsAllProviders } = await collectProviders(storage.diskSessions);
    return {
      collectedAt: now(),
      memory,
      providers,
      totalTokensAllProviders,
      totalSessionsAllProviders,
      disk: storage.disk,
    };
  }

  const failedProbes = new Set();
  async function refreshLimits() {
    if (typeof probeProviderLimits === 'function') {
      const driverIds = Object.keys(drivers);
      const results = await Promise.allSettled(driverIds.map(async driverId => {
        const limits = await probeProviderLimits(driverId);
        if (Array.isArray(limits) && limits.length && telemetryHistory) {
          await telemetryHistory.recordLimits(driverId, limits);
        }
      }));
      failedProbes.clear();
      results.forEach((result, i) => {
        if (result.status === 'rejected') failedProbes.add(driverIds[i]);
      });
    }
    return getSnapshot();
  }

  return {
    getSnapshot,
    refreshLimits,
    isAllowedPath,
    userDataDir,
    contextMemoryDir,
    personalSkillsDir,
  };
}

module.exports = {
  createTelemetryService,
  projectStorageKey,
  isPathInside,
  measurePath,
};
