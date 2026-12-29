const { CLIDriver } = require('../base.cjs');

const antigravityQuotaArgs = ['usage', '--json'];

class AntigravityDriver extends CLIDriver {
  constructor() {
    super('antigravity', 'Antigravity');
    this.binaryName = 'agy';
    this.authStatusArgs = antigravityQuotaArgs;
    // Only the native agy.exe is usable on Windows; .cmd shims are ignored (known dirs include %LOCALAPPDATA%\agy\bin and ~/.local/bin).
    this.windowsExtensions = ['.exe'];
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
      return {
        nativeId: result?.conversation_id, kind: success ? 'assistant' : 'error', final: true,
        output: success ? result.response : result?.error ?? 'A execução do Antigravity falhou.',
        report: success ? result.response : undefined,
      };
    }
    const step = message.step_update;
    if (message.event === 'step_update' && step?.state === 'DONE' && typeof step.tool_name === 'string') {
      return { kind: 'tool', output: '[Ferramenta · Antigravity] ' + step.tool_name };
    }
    return null;
  }
}

module.exports = { AntigravityDriver, antigravityQuotaArgs };
