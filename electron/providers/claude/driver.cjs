const { CLIDriver } = require('../base.cjs');

const claudeQuotaArgs = [
  '-p', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json',
  '--no-session-persistence', '--tools', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
  '--settings', '{"disableAllHooks":true}',
];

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
      return {
        ...result, report: event.is_error ? '' : event.result, parts: denied.length ? [result, {
          kind: 'notice', output: 'O Claude recusou ' + denied.length + (denied.length === 1 ? ' solicitação de ferramenta' : ' solicitações de ferramentas') + ' por falta de permissão.',
        }] : [result],
      };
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

module.exports = { ClaudeCodeDriver, claudeQuotaArgs };
