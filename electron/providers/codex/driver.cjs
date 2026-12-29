const { access } = require('node:fs/promises');
const path = require('node:path');
const { CLIDriver, exec } = require('../base.cjs');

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
      if (event.item?.type === 'agent_message') {
        const { text, phase } = event.item;
        return { kind: 'assistant', output: text, report: phase === 'commentary' ? undefined : text };
      }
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

  async locateBinary() {
    const binary = await super.locateBinary();
    if (binary || process.platform !== 'win32') return binary;
    return this.locateDesktopBinary();
  }

  async locateDesktopBinary() {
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

module.exports = { CodexDriver };
