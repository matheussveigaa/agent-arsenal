const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const pty = require('node-pty');

const HISTORY_LIMIT = 200 * 1024;
const FLUSH_CHUNK = 65536;
const MAX_WRITE_LENGTH = 65536;

function isExecutable(filePath) {
  if (!filePath) return false;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (process.platform !== 'win32') fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isDirectory(dirPath) {
  if (!dirPath || typeof dirPath !== 'string') return false;
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function findInPath(names, extraDirs = []) {
  const pathEnv = process.env.PATH || process.env.Path || '';
  const dirs = [...pathEnv.split(path.delimiter).filter(Boolean), ...extraDirs];
  for (const name of names) {
    if (path.isAbsolute(name) && isExecutable(name)) return name;
    for (const dir of dirs) {
      const candidate = path.join(dir, name);
      if (isExecutable(candidate)) return candidate;
    }
  }
  return null;
}

function detectProfiles(platform = process.platform, env = process.env) {
  const profiles = [];
  if (platform === 'win32') {
    const systemRoot = env.SystemRoot || 'C:\\Windows';
    const programFiles = env.ProgramFiles || 'C:\\Program Files';
    const localAppData = env.LOCALAPPDATA || '';
    const candidates = [
      {
        id: 'pwsh',
        name: 'PowerShell 7',
        names: ['pwsh.exe'],
        extraDirs: [path.join(programFiles, 'PowerShell', '7')],
        args: ['-NoLogo'],
      },
      {
        id: 'powershell',
        name: 'Windows PowerShell',
        names: ['powershell.exe'],
        extraDirs: [path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0')],
        args: ['-NoLogo'],
      },
      {
        id: 'cmd',
        name: 'Command Prompt',
        names: ['cmd.exe'],
        extraDirs: [path.join(systemRoot, 'System32')],
        args: [],
      },
      {
        id: 'git-bash',
        name: 'Git Bash',
        names: [
          path.join(programFiles, 'Git', 'bin', 'bash.exe'),
          path.join(programFiles, 'Git', 'usr', 'bin', 'bash.exe'),
          ...(localAppData ? [path.join(localAppData, 'Programs', 'Git', 'bin', 'bash.exe')] : []),
        ],
        extraDirs: [],
        args: ['--login', '-i'],
      },
    ];
    for (const item of candidates) {
      const command = findInPath(item.names, item.extraDirs);
      if (command) {
        profiles.push({
          id: item.id,
          name: item.name,
          command,
          args: item.args,
          default: false,
        });
      }
    }
    if (!profiles.length) {
      profiles.push({ id: 'cmd', name: 'Command Prompt', command: 'cmd.exe', args: [], default: true });
    } else {
      const defaultOrder = ['pwsh', 'powershell', 'cmd'];
      const chosen = defaultOrder.find(id => profiles.some(p => p.id === id)) || profiles[0].id;
      for (const profile of profiles) profile.default = profile.id === chosen;
    }
    return profiles;
  }

  const extraDirs = ['/bin', '/usr/bin', '/usr/local/bin', '/opt/homebrew/bin'];
  const seenCommands = new Set();
  const shellEnv = env.SHELL;
  if (shellEnv && isExecutable(shellEnv)) {
    const base = path.basename(shellEnv);
    seenCommands.add(shellEnv);
    profiles.push({
      id: 'default-shell',
      name: `${base} ($SHELL)`,
      command: shellEnv,
      args: [],
      default: true,
    });
  }

  for (const item of [
    { id: 'zsh', name: 'Zsh', names: ['zsh'] },
    { id: 'bash', name: 'Bash', names: ['bash'] },
    { id: 'sh', name: 'POSIX sh', names: ['sh'] },
  ]) {
    const command = findInPath(item.names, extraDirs);
    if (command && !seenCommands.has(command)) {
      seenCommands.add(command);
      profiles.push({ id: item.id, name: item.name, command, args: [], default: false });
    }
  }

  if (!profiles.length) {
    profiles.push({ id: 'sh', name: 'POSIX sh', command: '/bin/sh', args: [], default: true });
  } else if (!profiles.some(p => p.default)) {
    const preferred = ['bash', 'sh'].find(id => profiles.some(p => p.id === id)) || profiles[0].id;
    for (const profile of profiles) profile.default = profile.id === preferred;
  }
  return profiles;
}

function clampSize(value, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(2, Math.min(1000, Math.floor(num)));
}

function resolveCwd(cwd, project) {
  if (isDirectory(cwd)) return path.resolve(cwd);
  if (isDirectory(project)) return path.resolve(project);
  return os.homedir();
}

/**
 * @param {{ emit?: (event: Record<string, any>) => void, ptyImpl?: typeof pty }} [options]
 */
function createShellTerminalService({ emit, ptyImpl = pty } = {}) {
  const shells = new Map();
  let sequence = 0;

  function toSession(record) {
    return {
      id: record.id,
      title: record.title,
      profileId: record.profileId,
      profileName: record.profileName,
      command: record.command,
      cwd: record.cwd,
      project: record.project,
      createdAt: record.createdAt,
      exited: record.exited,
      exitCode: record.exitCode,
    };
  }

  function listProfiles() {
    return detectProfiles();
  }

  function list() {
    return Array.from(shells.values(), toSession);
  }

  function flush(id, record) {
    if (!record.attached || shells.get(id) !== record) return;
    clearTimeout(record.flushTimer);
    record.flushTimer = null;
    if (record.awaitingWrite) return;
    if (record.output) {
      const data = record.output.slice(0, FLUSH_CHUNK);
      record.output = record.output.slice(data.length);
      record.awaitingWrite = true;
      emit?.({ type: 'shell-output', id, data });
    }
    if (record.paused && record.output.length < FLUSH_CHUNK && !record.exited && !record.killing) {
      record.paused = false;
      try { record.pty.resume(); } catch { /* PTY already exited */ }
    }
  }

  function create(options = {}) {
    const profiles = listProfiles();
    const profile = (options.profileId && profiles.find(p => p.id === options.profileId))
      || profiles.find(p => p.default)
      || profiles[0];
    const cwd = resolveCwd(options.cwd, options.project);
    const project = isDirectory(options.project) ? path.resolve(options.project) : cwd;
    const cols = clampSize(options.cols, 100);
    const rows = clampSize(options.rows, 30);
    const id = 'shell-' + crypto.randomUUID();
    sequence += 1;
    const rawTitle = typeof options.title === 'string' ? options.title.trim() : '';
    const title = (rawTitle || `${profile.name} #${sequence}`).slice(0, 120);

    const terminal = ptyImpl.spawn(profile.command, profile.args, {
      name: 'xterm-256color',
      cols,
      rows,
      cwd,
      env: {
        ...process.env,
        TERM: 'xterm-256color',
        TERM_PROGRAM: 'agent-arsenal',
      },
    });

    let resolveExited;
    const exitedPromise = new Promise(resolve => { resolveExited = resolve; });

    const record = {
      id,
      title,
      profileId: profile.id,
      profileName: profile.name,
      command: profile.command,
      cwd,
      project,
      createdAt: new Date().toISOString(),
      pty: terminal,
      history: '',
      output: '',
      attached: false,
      awaitingWrite: false,
      paused: false,
      killing: false,
      exited: false,
      exitCode: undefined,
      flushTimer: null,
      exitedPromise,
    };

    terminal.onData(data => {
      record.history = (record.history + data).slice(-HISTORY_LIMIT);
      if (!record.attached) return;
      record.output += data;
      if (record.output.length >= FLUSH_CHUNK) {
        if (record.awaitingWrite && !record.paused && !record.killing) {
          record.paused = true;
          try { terminal.pause(); } catch { /* Ignore if unsupported */ }
        }
        flush(id, record);
      } else {
        record.flushTimer ??= setTimeout(() => flush(id, record), 16);
      }
    });

    terminal.onExit(({ exitCode, signal }) => {
      record.exited = true;
      record.exitCode = exitCode ?? (signal ? 128 + signal : 0);
      record.paused = false;
      clearTimeout(record.flushTimer);
      record.flushTimer = null;
      if (record.attached) flush(id, record);
      if (shells.has(id)) {
        emit?.({ type: 'shell-exit', id, exitCode: record.exitCode });
        emit?.({ type: 'shell-updated', shell: toSession(record) });
      }
      resolveExited();
    });

    shells.set(id, record);
    const session = toSession(record);
    emit?.({ type: 'shell-created', shell: session });
    return session;
  }

  function attach(id) {
    const record = shells.get(id);
    if (!record) return;
    record.attached = true;
    record.awaitingWrite = false;
    clearTimeout(record.flushTimer);
    record.flushTimer = null;
    record.output = record.history;
    if (record.output) flush(id, record);
  }

  function written(id) {
    const record = shells.get(id);
    if (!record?.awaitingWrite) return;
    record.awaitingWrite = false;
    flush(id, record);
  }

  function detach(id) {
    const record = shells.get(id);
    if (!record) return;
    record.attached = false;
    record.awaitingWrite = false;
    record.output = '';
    clearTimeout(record.flushTimer);
    record.flushTimer = null;
    if (record.paused && !record.exited && !record.killing) {
      record.paused = false;
      try { record.pty.resume(); } catch { /* Ignore */ }
    }
  }

  function write(id, data) {
    if (typeof data !== 'string' || data.length > MAX_WRITE_LENGTH) return false;
    const record = shells.get(id);
    if (!record || record.exited || record.killing) return false;
    try {
      record.pty.write(data);
      return true;
    } catch {
      return false;
    }
  }

  function resize(id, cols, rows) {
    const record = shells.get(id);
    if (!record || record.exited || record.killing) return false;
    const safeCols = clampSize(cols, 100);
    const safeRows = clampSize(rows, 30);
    try {
      record.pty.resize(safeCols, safeRows);
      return true;
    } catch {
      return false;
    }
  }

  function rename(id, title) {
    const record = shells.get(id);
    if (!record) throw new Error('Terminal não encontrado.');
    const next = typeof title === 'string' ? title.trim() : '';
    record.title = (next || record.profileName).slice(0, 120);
    const session = toSession(record);
    emit?.({ type: 'shell-updated', shell: session });
    return session;
  }

  async function kill(id) {
    const record = shells.get(id);
    if (!record) return;
    shells.delete(id);
    clearTimeout(record.flushTimer);
    record.flushTimer = null;
    record.attached = false;
    record.output = '';
    if (!record.exited) {
      record.killing = true;
      try {
        if (record.paused) {
          record.paused = false;
          record.pty.resume();
        }
        record.pty.kill(process.platform === 'win32' ? undefined : 'SIGKILL');
      } catch { /* Already exited */ }
      await Promise.race([
        record.exitedPromise,
        new Promise(resolve => setTimeout(resolve, 3000)),
      ]);
    }
    emit?.({ type: 'shell-closed', id });
  }

  async function killAll() {
    const ids = Array.from(shells.keys());
    await Promise.allSettled(ids.map(id => kill(id)));
  }

  return {
    listProfiles,
    list,
    create,
    attach,
    written,
    detach,
    write,
    resize,
    rename,
    kill,
    killAll,
  };
}

module.exports = { createShellTerminalService, detectProfiles };
