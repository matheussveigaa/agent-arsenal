const { execFile } = require('node:child_process');
const { access } = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');

const exec = promisify(execFile);

class CLIDriver {
  constructor(id, displayName) {
    this.id = id;
    this.displayName = displayName;
    this.binaryName = id;
    this.npmEntry = [];
    this.authStatusArgs = [];
  }

  async detectBinaryPath() {
    const windows = process.platform === 'win32';
    const locator = windows ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'where.exe') : 'which';
    const query = windows ? '$PATH:' + this.binaryName : this.binaryName;
    try {
      const { stdout } = await exec(locator, [query], { timeout: 5000, windowsHide: true });
      return stdout.split(/\r?\n/).map(line => line.trim()).find(line => line && (!windows || /\.(exe|cmd|bat)$/i.test(line))) || null;
    } catch { return null; }
  }

  getInteractiveArgs(prompt) { return prompt ? ['--', prompt] : []; }
  authStatus(_result, _success) { return 'unknown'; }

  async diagnostic() {
    const binary = await this.detectBinaryPath();
    if (!binary) return { path: null, version: null, auth: 'unknown' };
    const invoke = async args => {
      const { command, commandArgs } = process.platform === 'win32' && /\.(cmd|bat)$/i.test(binary)
        ? await this.getNpmShimInvocation(binary, args) : { command: binary, commandArgs: args };
      return exec(command, commandArgs, { timeout: 5000, maxBuffer: 128 * 1024, windowsHide: true });
    };
    const [version, auth] = await Promise.allSettled([invoke(['--version']), invoke(this.authStatusArgs)]);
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
      const locator = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'where.exe');
      const { stdout } = await exec(locator, ['$PATH:node.exe'], { timeout: 5000, windowsHide: true })
        .catch(() => { throw new Error('Instale o Node.js ou use a versão nativa do agente.'); });
      return { command: stdout.trim().split(/\r?\n/)[0], commandArgs: [entry, ...args] };
    }
  }

  parseGuardrailTrigger(output) {
    // A terminal prompt is advisory only; the CLI itself enforces its permissions.
    const clean = output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
    return /(?:approve|allow|permission|approval|permitir|aprovar|permiss[aã]o)/i.test(clean) ? clean.slice(-500) : null;
  }
}

module.exports = { CLIDriver, exec };
