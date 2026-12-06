const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const windows = process.platform === 'win32';
const root = path.resolve(__dirname, '..');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(get) {
  let lastError;
  for (let attempt = 0; attempt < 100; attempt++) {
    try { const value = await get(); if (value) return value; } catch (error) { lastError = error; }
    await pause(150);
  }
  throw new Error('Timed out: ' + get + ' ' + (lastError?.message || ''));
}

async function client(url) {
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = event => reject(new Error(`DevTools ${url}: ${event.message ?? event.error?.message ?? 'falha de conexão'}`, { cause: event.error }));
  });
  let counter = 0;
  return {
    close: () => ws.close(),
    run(expression) { return this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); },
    send(method, params) {
      const id = ++counter;
      return new Promise((resolve, reject) => {
        const listener = message => {
          const reply = JSON.parse(message.data);
          if (reply.id !== id) return;
          ws.removeEventListener('message', listener);
          const error = reply.error || reply.result?.exceptionDetails;
          if (error) reject(new Error((params.expression || method) + '\n' + JSON.stringify(error)));
          else resolve(reply.result.result?.value);
        };
        ws.addEventListener('message', listener);
        ws.send(JSON.stringify({ id, method, params }));
      });
    },
  };
}

(async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-autonomous-ui-'));
  const profile = path.join(temporary, 'profile');
  const project = path.join(temporary, 'Projeto');
  const fixtureBin = path.join(temporary, 'bin');
  await Promise.all([profile, project, fixtureBin].map(folder => fs.mkdir(folder, { recursive: true })));

  const cli = await fs.readFile(path.join(__dirname, 'fixtures', 'provider-cli.cjs'));
  for (const [name, entryPath] of [
    ['claude', ['@anthropic-ai', 'claude-code', 'cli.js']],
    ['codex', ['@openai', 'codex', 'bin', 'codex.js']],
  ]) {
    const program = path.join(fixtureBin, name);
    await fs.writeFile(program, cli, { mode: 0o755 });
    if (windows) {
      const entry = path.join(fixtureBin, 'node_modules', ...entryPath);
      await fs.mkdir(path.dirname(entry), { recursive: true });
      await fs.writeFile(entry, `process.argv[1] = ${JSON.stringify(program)}; require(process.argv[1]);\n`);
      await fs.writeFile(program + '.cmd', '@echo off\r\n');
    }
  }

  let processHandle;
  let app;
  let main;
  try {
    const logPath = path.join(temporary, 'app.log');
    const log = await fs.open(logPath, 'w');
    const executable = path.join(root, 'release', windows ? 'win-unpacked/Agent Arsenal.exe' : 'linux-unpacked/agent-arsenal');
    const args = ['--no-sandbox', '--disable-gpu', '--inspect=0', '--remote-debugging-port=0', '--user-data-dir=' + profile];
    const env = { ...process.env, CODEX_HOME: path.join(temporary, 'codex-home'), CLAUDE_CONFIG_DIR: path.join(temporary, 'claude-home') };
    const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path') ?? 'PATH';
    env[pathKey] = fixtureBin + path.delimiter + (windows ? env[pathKey] : '/usr/local/bin:/usr/bin:/bin');
    processHandle = spawn(windows ? executable : 'xvfb-run', windows ? args : ['-a', executable, ...args],
      { cwd: root, env, windowsHide: true, stdio: ['ignore', log.fd, log.fd] });
    await log.close();

    const inspect = await waitFor(async () => (await fs.readFile(logPath, 'utf8')).match(/ws:\/\/127\.0\.0\.1:\d+\/[^\s]+/)?.[0]);
    main = await waitFor(() => client(inspect));
    const port = await waitFor(async () => (await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
    const target = await waitFor(async () => (await (await fetch('http://127.0.0.1:' + port + '/json/list')).json()).find(item => item.url.includes('dist/index.html')));
    app = await client(target.webSocketDebuggerUrl);
    if (windows) await main.run(`process.mainModule.require('electron').BrowserWindow.getAllWindows().forEach(w => w.webContents.setBackgroundThrottling(false)); true`);
    await waitFor(() => app.run('Boolean(document.querySelector(".projects"))'));
    await main.run(`process.mainModule.require('electron').dialog.showOpenDialog = async () => ({ filePaths: [${JSON.stringify(project)}] }); true`);
    await app.run('document.querySelector(".projects summary").click()');
    await app.run('document.querySelector(".projects-menu > button").click()');
    await waitFor(() => app.run(`document.querySelector(".projects summary")?.textContent.includes("Projeto")`));

    for (const provider of ['claude', 'codex']) {
      await app.run(`(() => {
        document.querySelector('.switch button').click();
        document.querySelector('.orchestrator-mode input:not(:checked)')?.click();
        Array.from(document.querySelectorAll('.harness'))
          .find(button => button.textContent.toLowerCase().includes(${JSON.stringify(provider)})).click();
        const task = document.querySelector('#session-task');
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')
          .set.call(task, ${JSON.stringify('Verificar padrões da nova sessão autônoma ' + provider)});
        task.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await waitFor(() => app.run('!document.querySelector(".launch .primary")?.disabled'));
      await app.run('document.querySelector(".launch .primary").click()');

      await waitFor(() => app.run(`document.querySelector('.conversation-history')?.textContent.includes(${JSON.stringify('Launch defaults: ' + provider)}) &&
        !document.querySelector('.orchestrator-stop')`));
      await waitFor(() => app.run('document.querySelector(".autonomous-chat-toggle input[type=checkbox]")?.checked === false'));
      await app.run('document.querySelector(".autonomous-chat-toggle input[type=checkbox]").click()');
      await waitFor(() => app.run('document.querySelector(".autonomous-chat-toggle input[type=checkbox]")?.checked === true'));

      await app.run(`(() => {
        const input = document.querySelector('.orchestrator-composer textarea');
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')
          .set.call(input, ${JSON.stringify('approval-test ' + JSON.stringify({ command: 'echo ui-auto-' + provider, variant: 'extra' }))});
        input.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await waitFor(() => app.run('document.querySelector(".orchestrator-send")?.disabled === false'));
      await app.run('document.querySelector(".orchestrator-send").click()');
      await waitFor(() => app.run(`(() => {
        const history = document.querySelector('.conversation-history')?.textContent ?? '';
        return history.includes('modo autônomo') && history.includes('Permission granted')
          && !document.querySelector('.conversation-approval');
      })()`));

      await app.run('document.querySelector(".autonomous-chat-toggle input[type=checkbox]").click()');
      await waitFor(() => app.run('document.querySelector(".autonomous-chat-toggle input[type=checkbox]")?.checked === false'));
      await app.run(`(() => {
        const input = document.querySelector('.orchestrator-composer textarea');
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')
          .set.call(input, ${JSON.stringify('approval-test ' + JSON.stringify({ command: 'echo ui-auto-' + provider }))});
        input.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await waitFor(() => app.run('document.querySelector(".orchestrator-send")?.disabled === false'));
      await app.run('document.querySelector(".orchestrator-send").click()');
      await waitFor(() => app.run('Boolean(document.querySelector(".conversation-approval"))'));
      await app.run('document.querySelector(".autonomous-chat-toggle input[type=checkbox]").click()');
      await waitFor(() => app.run(`(() => {
        const history = document.querySelector('.conversation-history')?.textContent ?? '';
        return history.split('modo autônomo').length === 3 && history.split('Permission granted').length === 3
          && !document.querySelector('.conversation-approval');
      })()`));
    }
    console.log('Claude e Codex: opção de modo autônomo no chat verificada na interface.');
  } finally {
    app?.close();
    main?.close();
    if (processHandle && processHandle.exitCode === null) processHandle.kill();
    await fs.rm(temporary, { recursive: true, force: true, maxRetries: 5 });
  }
})().then(() => process.exit(0)).catch(error => { console.error(error); process.exit(1); });
