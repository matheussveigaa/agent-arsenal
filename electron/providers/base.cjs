const { execFile } = require('node:child_process');
const { access, stat } = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');
const { getDefaultResolver } = require('./binary-resolver.cjs');

const exec = promisify(execFile);

const NEGATIVE_CACHE_TTL_MS = 3000;
const VERSION_TIMEOUT_MS = 12000;
const AUTH_TIMEOUT_MS = 15000;
const PROBE_RETRY_DELAYS_MS = [250, 750];
const MAX_LOCK_ATTEMPTS = 3;
const MAX_TIMEOUT_ATTEMPTS = 2;
const TRANSIENT_CODES = new Set(['EBUSY', 'EAGAIN', 'ETXTBSY', 'EMFILE', 'EPERM']);
const LOCK_OUTPUT = /\b(?:locked|lock file|another instance|resource busy|database is locked|text file busy)\b/i;

/** Environment for non-interactive probes: no colours, no update/onboarding chatter, no TTY assumptions. */
function probeEnvironment(base = process.env) {
  return {
    ...base, CI: '1', NO_COLOR: '1', FORCE_COLOR: '0', TERM: 'dumb', NO_UPDATE_NOTIFIER: '1',
    DISABLE_AUTOUPDATER: '1', npm_config_update_notifier: 'false', npm_config_fund: 'false',
  };
}

/** Runs a CLI with stdin closed so it can never wait for an answer. */
/** @param {string} command @param {string[]} args @param {{ timeout?: number, verbatim?: boolean }} [options] */
function runProbe(command, args, { timeout, verbatim = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, {
      timeout, maxBuffer: 128 * 1024, windowsHide: true, env: probeEnvironment(), windowsVerbatimArguments: verbatim,
    }, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }));
      else resolve({ stdout: String(stdout), stderr: String(stderr) });
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end();
  });
}

function isTimeout(error) { return error?.killed === true || error?.code === 'ETIMEDOUT'; }

function isTransient(error) {
  return isTimeout(error) || TRANSIENT_CODES.has(error?.code) || LOCK_OUTPUT.test(`${error?.stdout ?? ''}\n${error?.stderr ?? ''}`);
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

class CLIDriver {
  constructor(id, displayName) {
    this.id = id;
    this.displayName = displayName;
    this.binaryName = id;
    this.npmEntry = [];
    this.authStatusArgs = [];
    this.windowsExtensions = undefined;
    this.knownDirectories = [];
    this.resolver = undefined;
    this.probeRetryDelays = PROBE_RETRY_DELAYS_MS;
    this.negativeCacheTtl = NEGATIVE_CACHE_TTL_MS;
    this.versionTimeout = VERSION_TIMEOUT_MS;
    this.authTimeout = AUTH_TIMEOUT_MS;
    this.detection = { binary: null, missingAt: 0, pending: null };
  }

  /** Cached detection: found paths are re-validated cheaply, misses expire quickly so installs are seen. */
  async detectBinaryPath() {
    const { binary, missingAt, pending } = this.detection;
    if (binary) {
      if (await stat(binary).then(item => item.isFile(), () => false)) return binary;
      this.detection = { binary: null, missingAt: 0, pending: null };
    } else if (pending) return pending;
    else if (missingAt && Date.now() - missingAt < this.negativeCacheTtl) return null;
    const lookup = this.locateBinary().catch(() => null).then(found => {
      this.detection = found ? { binary: found, missingAt: 0, pending: null } : { binary: null, missingAt: Date.now(), pending: null };
      return found;
    });
    this.detection = { ...this.detection, pending: lookup };
    return lookup;
  }

  invalidateDetection() { this.detection = { binary: null, missingAt: 0, pending: null }; }

  /** Drops cached results (including the negative cache) and searches again. */
  redetectBinaryPath() {
    this.invalidateDetection();
    return this.detectBinaryPath();
  }

  async locateBinary() {
    return (this.resolver ?? getDefaultResolver()).resolve(this.binaryName, {
      extensions: this.windowsExtensions, directories: this.knownDirectories,
    });
  }

  getInteractiveArgs(prompt) { return prompt ? ['--', prompt] : []; }
  authStatus(_result, _success) { return 'unknown'; }

  async invokeProbe(binary, args, timeout) {
    if (process.platform !== 'win32' || !/\.(cmd|bat)$/i.test(binary)) return runProbe(binary, args, { timeout });
    try {
      const { command, commandArgs } = await this.getNpmShimInvocation(binary, args);
      return await runProbe(command, commandArgs, { timeout });
    } catch (error) {
      if (error?.killed !== undefined || error?.code !== undefined) throw error;
      // Not an npm layout we recognise (pnpm, scoop, wrappers): run the shim through cmd.exe. Arguments are fixed literals.
      const comspec = process.env.ComSpec || path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
      return runProbe(comspec, ['/d', '/s', '/c', `""${binary}" ${args.join(' ')}"`], { timeout, verbatim: true });
    }
  }

  /** Retries timeouts (cold start) and lock/busy errors; exit-code failures such as "not logged in" are final. */
  async probe(binary, args, timeout) {
    let timeouts = 0;
    for (let attempt = 0; ; attempt++) {
      try { return await this.invokeProbe(binary, args, timeout); }
      catch (error) {
        timeouts += isTimeout(error) ? 1 : 0;
        const limit = timeouts > 0 && !LOCK_OUTPUT.test(`${error?.stdout}\n${error?.stderr}`) ? MAX_TIMEOUT_ATTEMPTS : MAX_LOCK_ATTEMPTS;
        if (!isTransient(error) || attempt + 1 >= limit) throw error;
        await sleep(this.probeRetryDelays[Math.min(attempt, this.probeRetryDelays.length - 1)] ?? 0);
      }
    }
  }

  async diagnostic() {
    const binary = await this.detectBinaryPath();
    if (!binary) return { path: null, version: null, auth: 'unknown' };
    const [version, auth] = await Promise.allSettled([
      this.probe(binary, ['--version'], this.versionTimeout),
      this.probe(binary, this.authStatusArgs, this.authTimeout),
    ]);
    const authState = auth.status === 'fulfilled' ? this.authStatus(auth.value, true)
      : auth.reason?.code === 1 ? this.authStatus(auth.reason, false) : 'unknown';
    return {
      path: binary,
      version: version.status === 'fulfilled' ? version.value.stdout.trim().split(/\r?\n/)[0].slice(0, 120) || null : null,
      auth: authState,
    };
  }

  async getNpmShimInvocation(binary, args) {
    const directory = path.dirname(binary);
    const entry = path.join(directory, 'node_modules', ...this.npmEntry);
    try { await access(entry); } catch {
      throw new Error('O atalho .cmd deste agente não aponta para uma instalação npm reconhecida. Use o executável nativo do agente para iniciar com uma tarefa.');
    }
    const localNode = path.join(directory, 'node.exe');
    try {
      await access(localNode);
      return { command: localNode, commandArgs: [entry, ...args] };
    } catch {
      const resolved = await getDefaultResolver().resolve('node', { extensions: ['.exe'] });
      if (!resolved) throw new Error('Instale o Node.js ou use a versão nativa do agente.');
      return { command: resolved, commandArgs: [entry, ...args] };
    }
  }

  parseGuardrailTrigger(output) {
    // A terminal prompt is advisory only; the CLI itself enforces its permissions.
    const clean = output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
    return /(?:approve|allow|permission|approval|permitir|aprovar|permiss[aã]o)/i.test(clean) ? clean.slice(-500) : null;
  }
}

module.exports = { CLIDriver, exec, runProbe, probeEnvironment };
