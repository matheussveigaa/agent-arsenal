const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { windows, root, waitFor, client } = require('./helpers.cjs');

(async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-launch-terminal-focus-ui-'));
  const profile = path.join(temporary, 'profile');
  const project = path.join(temporary, 'Projeto');
  const fixtureBin = path.join(temporary, 'bin');
  await Promise.all([profile, project, fixtureBin].map(folder => fs.mkdir(folder, { recursive: true })));

  const cli = await fs.readFile(path.join(__dirname, '..', 'fixtures', 'provider-cli.cjs'));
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

  const agyFixture = path.join(__dirname, '..', 'fixtures', 'antigravity-cli.cjs');
  if (windows) {
    await fs.writeFile(path.join(fixtureBin, 'agy.cmd'), `@echo off\r\n"${process.execPath}" "${agyFixture}" %*\r\n`);
  } else {
    await fs.writeFile(path.join(fixtureBin, 'agy'), `#!/bin/sh\nexec "${process.execPath}" "${agyFixture}" "$@"\n`, { mode: 0o755 });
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

    await main.run(`(() => {
      process.mainModule.require('electron').dialog.showOpenDialog = async () => ({ filePaths: [${JSON.stringify(project)}] });
      const { AntigravityDriver } = process.mainModule.require('./providers/registry.cjs');
      AntigravityDriver.prototype.detectBinaryPath = async () => ${JSON.stringify(windows ? path.join(fixtureBin, 'agy.cmd') : path.join(fixtureBin, 'agy'))};
      AntigravityDriver.prototype.getNpmShimInvocation = async (_, args) => ({
        command: ${JSON.stringify(process.execPath)},
        commandArgs: [${JSON.stringify(agyFixture)}, ...args],
      });
      return true;
    })()`);

    await waitFor(() => app.run('Boolean(document.querySelector(".projects"))'));
    await app.run('document.querySelector(".projects summary").click()');
    await app.run('document.querySelector(".projects-menu > button").click()');
    await waitFor(() => app.run('document.querySelector(".projects summary")?.textContent.includes("Projeto")'));

    async function launchFromAgentCenter(label, task) {
      await app.run(`(() => {
        document.querySelector('.switch button').click();
        document.querySelector('.orchestrator-mode input:not(:checked)')?.click();
        Array.from(document.querySelectorAll('.harness'))
          .find(button => button.textContent.toLowerCase().includes(${JSON.stringify(label)})).click();
        const input = document.querySelector('#session-task');
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, ${JSON.stringify(task)});
        input.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await waitFor(() => app.run('!document.querySelector(".launch .primary")?.disabled'));
      await app.run('document.querySelector(".launch .primary").click()');
    }

    async function activeTabTitle() {
      return app.run(`document.querySelector('.terminal-session-groups .terminal-tab-select[aria-pressed="true"] .terminal-session-task')?.textContent?.trim() ?? ''`);
    }

    async function isTerminalExpanded() {
      return app.run(`(() => {
        const dock = document.querySelector('.terminal-dock');
        const content = document.querySelector('.terminal-dock-content');
        return Boolean(dock && !dock.classList.contains('collapsed') && content && !content.hidden && content.getBoundingClientRect().height > 100);
      })()`);
    }

    for (const [provider, label] of [
      ['claude', 'claude'],
      ['codex', 'codex'],
      ['antigravity', 'antigravity'],
    ]) {
      const baseTask = `Base ${provider}`;
      const collapsedTask = `Expandir ${provider}`;
      const switchTask = `Trocar ${provider}`;

      // 1. Abre sessão inicial pela Central de Agentes
      await launchFromAgentCenter(label, baseTask);
      await waitFor(async () => (await activeTabTitle()) === baseTask && await isTerminalExpanded());

      // 2. Recolhe o terminal e abre nova sessão pela Central de Agentes -> deve expandir e focar a nova sessão
      await app.run('document.querySelector(\'[aria-label="Recolher painel"]\').click()');
      await waitFor(() => app.run('Boolean(document.querySelector(".terminal-dock.collapsed")) && document.querySelector(".terminal-dock-content")?.hidden === true'));

      await launchFromAgentCenter(label, collapsedTask);
      await waitFor(async () => (await isTerminalExpanded()) && (await activeTabTitle()) === collapsedTask);
      assert.equal(await app.run('Boolean(document.querySelector(".terminal-dock.collapsed"))'), false, `${provider}: terminal deve expandir ao abrir nova sessão`);
      assert.equal(await activeTabTitle(), collapsedTask, `${provider}: nova sessão deve ficar ativa após expandir`);

      // 3. Com terminal já expandido, volta para a sessão base e abre outra sessão -> deve trocar para a nova sessão
      await app.run(`Array.from(document.querySelectorAll('.terminal-session-groups .terminal-tab-select')).find(btn => btn.querySelector('.terminal-session-task')?.textContent?.trim() === ${JSON.stringify(baseTask)})?.click()`);
      await waitFor(async () => (await activeTabTitle()) === baseTask);

      await launchFromAgentCenter(label, switchTask);
      await waitFor(async () => (await isTerminalExpanded()) && (await activeTabTitle()) === switchTask);
      assert.equal(await activeTabTitle(), switchTask, `${provider}: terminal expandido deve trocar para a nova sessão aberta`);
    }

    console.log('Claude, Codex e Antigravity: abrir nova sessão pela central expande terminal recolhido e troca para a nova sessão.');
  } finally {
    app?.close();
    main?.close();
    if (processHandle && processHandle.exitCode === null) processHandle.kill();
    await fs.rm(temporary, { recursive: true, force: true, maxRetries: 5 });
  }
})().then(() => process.exit(0)).catch(error => { console.error(error); process.exit(1); });
