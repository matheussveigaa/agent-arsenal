const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');

const LOGIN_SHELL_TIMEOUT_MS = 8000;
const REGISTRY_TIMEOUT_MS = 4000;
const NPM_PREFIX_TIMEOUT_MS = 8000;
const PATH_START = '__ARSENAL_PATH_START__';
const PATH_END = '__ARSENAL_PATH_END__';
const WINDOWS_EXTENSIONS = ['.exe', '.cmd', '.bat'];
const REGISTRY_KEYS = [
  ['HKCU\\Environment', 'Path'],
  ['HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment', 'Path'],
];

function pathKey(env, platform) {
  if (platform !== 'win32') return 'PATH';
  return Object.keys(env).find(key => key.toLowerCase() === 'path') ?? 'Path';
}

function splitPath(value, platform) {
  const separator = platform === 'win32' ? ';' : ':';
  return String(value ?? '').split(separator).map(item => item.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean);
}

function dedupe(entries, platform) {
  const seen = new Set();
  return entries.filter(entry => {
    const key = platform === 'win32' ? entry.toLowerCase().replace(/[\\/]+$/, '') : entry;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function mergePath(current, extras, platform) {
  const separator = platform === 'win32' ? ';' : ':';
  return dedupe([...splitPath(current, platform), ...extras], platform).join(separator);
}

function expandWindowsVariables(value, env) {
  return value.replace(/%([^%]+)%/g, (match, name) => {
    const key = Object.keys(env).find(item => item.toLowerCase() === name.toLowerCase());
    return key ? env[key] : match;
  });
}

function parseRegistryPath(output, env) {
  const entries = [];
  for (const line of String(output).split(/\r?\n/)) {
    const match = line.match(/^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.*)$/i);
    if (match) entries.push(...splitPath(expandWindowsVariables(match[1], env), 'win32'));
  }
  return entries;
}

function parseLoginShellPath(output, platform) {
  const text = String(output);
  const start = text.lastIndexOf(PATH_START);
  const end = text.indexOf(PATH_END, start);
  if (start < 0 || end < 0) return [];
  return splitPath(text.slice(start + PATH_START.length, end), platform);
}

/** @param {string} command @param {string[]} args @param {{ timeout?: number, env?: NodeJS.ProcessEnv }} [options] */
function run(command, args, { timeout, env } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, { timeout, env, windowsHide: true, maxBuffer: 256 * 1024 }, (error, stdout) => {
      if (error) reject(error);
      else resolve({ stdout: String(stdout) });
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end();
  });
}

async function isFile(candidate) {
  try { return (await fs.promises.stat(candidate)).isFile(); } catch { return false; }
}

async function isExecutable(candidate, platform) {
  if (!await isFile(candidate)) return false;
  if (platform === 'win32') return true;
  try { await fs.promises.access(candidate, fs.constants.X_OK); return true; } catch { return false; }
}

function versionedDirectories(root, suffix) {
  try {
    return fs.readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
      .map(name => path.join(root, name, ...suffix));
  } catch { return []; }
}

/** Fixed install locations of common package managers and native installers. */
function knownDirectories({ platform, env, home }) {
  const join = (...parts) => path.join(...parts);
  if (platform === 'win32') {
    const appData = env.APPDATA || join(home, 'AppData', 'Roaming');
    const localAppData = env.LOCALAPPDATA || join(home, 'AppData', 'Local');
    return dedupe([
      join(appData, 'npm'), join(home, '.local', 'bin'), join(localAppData, 'pnpm'), join(localAppData, 'Volta', 'bin'),
      join(home, '.volta', 'bin'), join(home, '.bun', 'bin'), join(home, 'scoop', 'shims'), join(home, '.claude', 'local'),
      join(localAppData, 'agy', 'bin'),
      env.ProgramFiles && join(env.ProgramFiles, 'nodejs'), env.ChocolateyInstall && join(env.ChocolateyInstall, 'bin'),
    ].filter(Boolean), platform);
  }
  return dedupe([
    join(home, '.local', 'bin'), join(home, '.claude', 'local'), join(home, '.npm-global', 'bin'), join(home, '.volta', 'bin'),
    join(home, '.bun', 'bin'), join(home, '.cargo', 'bin'), join(home, 'n', 'bin'), join(home, '.local', 'share', 'pnpm'),
    join(home, '.yarn', 'bin'), join(home, '.asdf', 'shims'),
    '/usr/local/bin', '/opt/homebrew/bin', '/home/linuxbrew/.linuxbrew/bin', '/usr/bin', '/snap/bin',
    ...versionedDirectories(join(home, '.nvm', 'versions', 'node'), ['bin']),
    ...versionedDirectories(join(home, '.local', 'share', 'fnm', 'node-versions'), ['installation', 'bin']),
  ], platform);
}

/**
 * Resolves CLI binaries without relying on the PATH Electron inherited at launch: it also reads the
 * login shell PATH (POSIX), the current registry PATH (Windows) and well-known install locations.
 * All process access is injectable so tests can simulate an incomplete PATH.
 */
function createBinaryResolver(options = {}) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const home = options.home ?? os.homedir();
  const runCommand = options.run ?? run;
  const executable = options.isExecutable ?? (candidate => isExecutable(candidate, platform));
  const extraDirectories = options.extraDirectories ?? [];
  let environmentPromise = null;

  async function loginShellDirectories() {
    if (platform === 'win32') return [];
    const shell = env.SHELL || '/bin/sh';
    const fish = path.basename(shell) === 'fish';
    const script = fish ? `printf '%s%s%s' ${PATH_START} (string join : $PATH) ${PATH_END}`
      : `printf '%s%s%s' '${PATH_START}' "$PATH" '${PATH_END}'`;
    try {
      const { stdout } = await runCommand(shell, [fish ? '-lc' : '-ilc', script], {
        timeout: LOGIN_SHELL_TIMEOUT_MS, env: { ...env, TERM: 'dumb', CI: '1' },
      });
      return parseLoginShellPath(stdout, platform);
    } catch { return []; }
  }

  async function registryDirectories() {
    if (platform !== 'win32') return [];
    const systemRoot = env.SystemRoot || env.SYSTEMROOT || 'C:\\Windows';
    const reg = path.join(systemRoot, 'System32', 'reg.exe');
    const entries = [];
    for (const [key, name] of [...REGISTRY_KEYS].reverse()) {
      try {
        const { stdout } = await runCommand(reg, ['query', key, '/v', name], { timeout: REGISTRY_TIMEOUT_MS });
        entries.push(...parseRegistryPath(stdout, env));
      } catch { /* Key missing or unreadable: keep the inherited PATH. */ }
    }
    return entries;
  }

  async function npmGlobalDirectory() {
    try {
      // Node refuses to spawn .cmd files directly on Windows, so go through cmd.exe with a fixed command line.
      const [command, args] = platform === 'win32'
        ? [env.ComSpec || path.join(env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe'), ['/d', '/s', '/c', 'npm config get prefix']]
        : ['npm', ['config', 'get', 'prefix']];
      const { stdout } = await runCommand(command, args, { timeout: NPM_PREFIX_TIMEOUT_MS, env });
      const prefix = stdout.trim();
      return prefix ? [platform === 'win32' ? prefix : path.join(prefix, 'bin')] : [];
    } catch { return []; }
  }

  /** Merges login-shell/registry PATH into the live environment once; `force` re-reads it. */
  function ensurePath({ force = false } = {}) {
    if (!environmentPromise || force) {
      environmentPromise = (async () => {
        const discovered = platform === 'win32' ? await registryDirectories() : await loginShellDirectories();
        const key = pathKey(env, platform);
        env[key] = mergePath(env[key], discovered, platform);
        return env[key];
      })();
    }
    return environmentPromise;
  }

  async function findIn(directories, name, extensions) {
    const candidates = platform === 'win32' ? extensions.map(extension => name + extension) : [name];
    for (const directory of directories) {
      for (const candidate of candidates) {
        const file = path.join(directory, candidate);
        if (await executable(file)) return file;
      }
    }
    return null;
  }

  /**
   * @param {string} name binary name without extension
   * @param {{ extensions?: string[], directories?: string[] }} [query]
   */
  async function resolve(name, query = {}) {
    const extensions = query.extensions ?? WINDOWS_EXTENSIONS;
    const extra = [...extraDirectories, ...(query.directories ?? [])];
    const inherited = splitPath(env[pathKey(env, platform)], platform);
    let found = await findIn(inherited, name, extensions);
    if (found) return found;
    await ensurePath();
    found = await findIn(splitPath(env[pathKey(env, platform)], platform), name, extensions)
      ?? await findIn([...extra, ...knownDirectories({ platform, env, home })], name, extensions);
    if (found) return found;
    return findIn(await npmGlobalDirectory(), name, extensions);
  }

  return { resolve, ensurePath, platform };
}

let defaultResolver = null;
function getDefaultResolver() {
  defaultResolver ??= createBinaryResolver();
  return defaultResolver;
}

module.exports = {
  createBinaryResolver, getDefaultResolver, knownDirectories, mergePath, splitPath,
  parseRegistryPath, parseLoginShellPath, PATH_START, PATH_END, WINDOWS_EXTENSIONS,
};
