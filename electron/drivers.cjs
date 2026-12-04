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
    if (event?.type === 'system' && event.subtype === 'init') return { nativeId: event.session_id };
    if (event?.type === 'result' && typeof event.result === 'string') {
      return { output: event.result, report: event.is_error ? '' : event.result };
    }
    if (event?.type === 'assistant' && Array.isArray(event.message?.content)) {
      return { output: event.message.content.map(block => {
        if (block.type === 'text') return block.text;
        if (block.type !== 'tool_use') return '';
        if ((block.name === 'Bash' || block.name === 'PowerShell') && typeof block.input?.command === 'string' && block.input.command.trim()) {
          return '[Comando · ' + block.name + '] ' + block.input.command;
        }
        return '[Ferramenta: ' + block.name + ']';
      }).filter(Boolean).join('\n') };
    }
    return null;
  }
}
class CodexDriver extends CLIDriver {
  constructor() {
    super('codex', 'OpenAI Codex');
    this.npmEntry = ['@openai', 'codex', 'bin', 'codex.js'];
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
    if (event?.type === 'thread.started') return { nativeId: event.thread_id };
    if (event?.type === 'item.completed') {
      if (event.item?.type === 'agent_message') return { output: event.item.text, report: event.item.text };
      if (event.item?.type === 'command_execution') {
        const { command, exit_code, status } = event.item;
        const result = Number.isInteger(exit_code) ? 'saída ' + exit_code : status === 'failed' ? 'falhou' : 'sem código de saída';
        const description = typeof command === 'string' && command.trim() ? command : 'comando não informado pelo CLI';
        return { output: '[Comando · ' + result + '] ' + description };
      }
    }
    if (event?.type === 'error') return { output: event.message };
    if (event?.type === 'turn.failed') return { output: event.error?.message };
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
module.exports = { CLIDriver, ClaudeCodeDriver, CodexDriver };
