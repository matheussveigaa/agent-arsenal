const { execFile } = require('node:child_process');
const { access } = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');
const exec = promisify(execFile);

class CLIDriver {
  constructor(id, displayName) { this.id = id; this.displayName = displayName; this.binaryName = id; }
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
class ClaudeCodeDriver extends CLIDriver {
  constructor() {
    super('claude', 'Claude Code');
    this.npmEntry = ['@anthropic-ai', 'claude-code', 'cli.js'];
    this.authStatusArgs = ['auth', 'status'];
  }
  authStatus({ stdout }) {
    try {
      const { loggedIn } = JSON.parse(stdout);
      return loggedIn === true ? 'authenticated' : loggedIn === false ? 'unauthenticated' : 'unknown';
    } catch { return 'unknown'; }
  }
  getInteractiveArgs(prompt, id) { return ['--session-id', id, ...super.getInteractiveArgs(prompt)]; }
  getPromptArgs(prompt, id) { return ['-p', '--output-format', 'stream-json', '--verbose', '--session-id', id, '--', prompt]; }
  getResumeArgs({ nativeId, background, prompt }) {
    return background
      ? ['-p', '--output-format', 'stream-json', '--verbose', '--resume', nativeId, '--', prompt]
      : ['--resume', nativeId];
  }
  reportOnlyArgs(args) { return ['--tools', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', ...args]; }
  workerEvent(event) {
    if (event?.type === 'system' && event.subtype === 'init') return { nativeId: event.session_id, model: event.model };
    if (event?.type === 'result' && typeof event.result === 'string') {
      const result = { output: event.result, kind: event.is_error ? 'error' : 'assistant', final: true };
      const denied = Array.isArray(event.permission_denials) ? event.permission_denials : [];
      return { ...result, report: event.is_error ? '' : event.result, parts: denied.length ? [result, {
        kind: 'notice', output: 'O Claude recusou ' + denied.length + (denied.length === 1 ? ' solicitação de ferramenta' : ' solicitações de ferramentas') + ' por falta de permissão.',
      }] : [result] };
    }
    if (event?.type === 'assistant' && Array.isArray(event.message?.content)) {
      const parts = [];
      for (const block of event.message.content) {
        if (block?.type === 'text') parts.push({ kind: 'assistant', output: block.text });
        if (block?.type !== 'tool_use') continue;
        const command = block.input?.command;
        const output = (block.name === 'Bash' || block.name === 'PowerShell') && typeof command === 'string' && command.trim()
          ? '[Comando · ' + block.name + '] ' + command
          : '[Ferramenta: ' + block.name + ']';
        parts.push({ kind: 'tool', output });
      }
      return { parts };
    }
    return null;
  }
}
class CodexDriver extends CLIDriver {
  constructor() {
    super('codex', 'OpenAI Codex');
    this.npmEntry = ['@openai', 'codex', 'bin', 'codex.js'];
    this.authStatusArgs = ['login', 'status'];
  }
  authStatus({ stdout, stderr }, success) {
    return success ? 'authenticated' : /not logged in|not authenticated/i.test(stdout + '\n' + stderr) ? 'unauthenticated' : 'unknown';
  }
  getInteractiveArgs(prompt) { return ['--no-alt-screen', ...super.getInteractiveArgs(prompt)]; }
  getPromptArgs(prompt) { return ['exec', '--json', '--', prompt]; }
  getResumeArgs({ nativeId, background, prompt }) {
    if (background) return ['exec', 'resume', '--json', '--', nativeId, prompt];
    return nativeId ? ['resume', '--no-alt-screen', '--', nativeId] : ['resume', '--no-alt-screen'];
  }
  reportOnlyArgs(args) {
    return ['--disable', 'shell_tool', '-c', 'sandbox_mode="read-only"', '-c', 'approval_policy="never"', '-c', 'web_search="disabled"', ...args];
  }
  workerEvent(event) {
    if (event?.type === 'thread.started') return { nativeId: event.thread_id, model: event.model, effort: event.effort };
    if (event?.type === 'item.completed') {
      if (event.item?.type === 'agent_message') return { kind: 'assistant', output: event.item.text, report: event.item.text };
      if (event.item?.type === 'command_execution') {
        const { command, exit_code, status } = event.item;
        if (status === 'declined') return { kind: 'notice', output: 'O Codex recusou a execução de um comando.' };
        const result = Number.isInteger(exit_code) ? 'saída ' + exit_code : status === 'failed' ? 'falhou' : 'sem código de saída';
        const description = typeof command === 'string' && command.trim() ? command : 'comando não informado pelo CLI';
        return { kind: 'tool', output: '[Comando · ' + result + '] ' + description };
      }
    }
    if (event?.type === 'error') return { kind: 'error', output: event.message };
    if (event?.type === 'turn.failed') return { kind: 'error', output: event.error?.message };
    return null;
  }

  async detectBinaryPath() {
    const binary = await super.detectBinaryPath();
    if (binary || process.platform !== 'win32') return binary;

    // Codex Desktop ships a CLI inside its MSIX package, outside Explorer's PATH.
    const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const query = "[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-AppxPackage -Name OpenAI.Codex -ErrorAction Stop | Sort-Object Version -Descending | Select-Object -ExpandProperty InstallLocation";
    try {
      const { stdout } = await exec(powershell, ['-NoProfile', '-NonInteractive', '-Command', query], { timeout: 5000, windowsHide: true });
      for (const location of stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean)) {
        const candidate = path.join(location, 'app', 'resources', 'codex.exe');
        try { await access(candidate); return candidate; } catch { /* Try the next registered package. */ }
      }
    } catch { /* No readable package registration. */ }
    return null;
  }
}
const antigravityQuotaArgs = ['usage', '--json'];

class AntigravityDriver extends CLIDriver {
  constructor() {
    super('antigravity', 'Antigravity');
    this.binaryName = 'agy';
    this.authStatusArgs = antigravityQuotaArgs;
  }

  async detectBinaryPath() {
    const binary = await super.detectBinaryPath();
    if (binary && (process.platform !== 'win32' || /\.exe$/i.test(binary))) return binary;
    const directory = process.platform === 'win32'
      ? process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'agy', 'bin')
      : path.join(require('node:os').homedir(), '.local', 'bin');
    if (!directory) return null;
    const candidate = path.join(directory, process.platform === 'win32' ? 'agy.exe' : 'agy');
    try { await access(candidate); return candidate; } catch { return null; }
  }

  authStatus({ stdout, stderr }, success) {
    if (/authentication required|not logged in|not signed in/i.test(stdout + '\n' + stderr)) return 'unauthenticated';
    return success ? 'authenticated' : 'unknown';
  }

  getInteractiveArgs(prompt) { return prompt ? ['-i', prompt] : []; }
  getPromptArgs(prompt) { return ['-p', prompt, '--output-format', 'stream-json']; }
  getResumeArgs({ nativeId, background, prompt }) {
    return ['--conversation', nativeId, ...(background ? this.getPromptArgs(prompt) : [])];
  }

  reportOnlyArgs(args) {
    const denied = ['command', 'read_file', 'write_file', 'read_url', 'execute_url', 'mcp'].map(resource => resource + '(*)');
    return ['--disable-slash-commands', '--settings', JSON.stringify({ permissions: { deny: denied } }), ...args];
  }

  workerEvent(message) {
    if (message.event === 'init') return { nativeId: message.conversation_id, model: message.init?.model, effort: message.init?.effort };
    if (message.event === 'result') {
      const result = message.result;
      const success = result?.status === 'SUCCESS';
      return { nativeId: result?.conversation_id, kind: success ? 'assistant' : 'error', final: true,
        output: success ? result.response : result?.error ?? 'A execução do Antigravity falhou.',
        report: success ? result.response : undefined };
    }
    const step = message.step_update;
    if (message.event === 'step_update' && step?.state === 'DONE' && typeof step.tool_name === 'string') {
      return { kind: 'tool', output: '[Ferramenta · Antigravity] ' + step.tool_name };
    }
    return null;
  }
}

module.exports = { CLIDriver, ClaudeCodeDriver, CodexDriver, AntigravityDriver, antigravityQuotaArgs };
