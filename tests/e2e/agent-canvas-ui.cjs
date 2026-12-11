const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { windows, root, waitFor, client } = require('./helpers.cjs');

(async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-canvas-'));
  const profile = path.join(temporary, 'profile');
  const project = path.join(temporary, 'Projeto Canvas');
  const bin = path.join(temporary, 'bin');
  await Promise.all([profile, project, bin].map(folder => fs.mkdir(folder, { recursive: true })));
  const fixture = name => path.join(__dirname, '..', 'fixtures', name);
  const providerScript = (await fs.readFile(fixture('provider-cli.cjs'), 'utf8')).replace(/\r\n/g, '\n');
  for (const [driver, entry] of [
    ['claude', ['@anthropic-ai', 'claude-code', 'cli.js']],
    ['codex', ['@openai', 'codex', 'bin', 'codex.js']],
  ]) {
    const script = path.join(bin, driver);
    await fs.writeFile(script, providerScript, { mode: 0o755 });
    if (windows) {
      const shim = path.join(bin, 'node_modules', ...entry);
      await fs.mkdir(path.dirname(shim), { recursive: true });
      await fs.writeFile(shim, `process.argv[1] = ${JSON.stringify(script)}; require(process.argv[1]);\n`);
      await fs.writeFile(script + '.cmd', '@echo off\r\n');
    }
  }
  const agyScript = path.join(bin, 'antigravity-cli.cjs');
  await fs.copyFile(fixture('antigravity-cli.cjs'), agyScript);
  if (!windows) {
    await fs.writeFile(path.join(bin, 'agy'), `#!/bin/sh\nexec "${process.execPath}" "${agyScript}" "$@"\n`, { mode: 0o755 });
  }

  let child;
  let app;
  let main;
  try {
    const executable = path.join(root, 'release', windows ? 'win-unpacked/Agent Arsenal.exe' : 'linux-unpacked/agent-arsenal');
    const args = ['--no-sandbox', '--disable-gpu', '--inspect=0', '--remote-debugging-port=0', '--user-data-dir=' + profile];
    const env = { ...process.env, CODEX_HOME: path.join(temporary, 'codex-home'), CLAUDE_CONFIG_DIR: path.join(temporary, 'claude-home') };
    const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path') ?? 'PATH';
    env[pathKey] = bin + path.delimiter + env[pathKey];
    const logPath = path.join(temporary, 'app.log');
    const log = await fs.open(logPath, 'w');
    child = spawn(windows ? executable : 'xvfb-run', windows ? args : ['-a', executable, ...args],
      { cwd: root, env, windowsHide: true, stdio: ['ignore', log.fd, log.fd] });
    await log.close();
    const inspector = await waitFor(async () => {
      const output = await fs.readFile(logPath, 'utf8');
      const address = output.match(/ws:\/\/127\.0\.0\.1:\d+\/[^\s]+/)?.[0];
      if (!address) throw new Error(output || 'Electron ainda sem saída');
      return address;
    });
    main = await waitFor(() => client(inspector));
    const port = await waitFor(async () => (await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
    const target = await waitFor(async () => (await (await fetch('http://127.0.0.1:' + port + '/json/list')).json())
      .find(item => item.url.includes('dist/index.html')));
    app = await client(target.webSocketDebuggerUrl);
    await main.run(`(() => {
      const { dialog, BrowserWindow } = process.mainModule.require('electron');
      dialog.showOpenDialog = async () => ({ filePaths: [${JSON.stringify(project)}] });
      BrowserWindow.getAllWindows().forEach(window => window.webContents.setBackgroundThrottling(false));
      if (${windows}) {
        const { AntigravityDriver } = process.mainModule.require('./providers/registry.cjs');
        AntigravityDriver.prototype.detectBinaryPath = async () => ${JSON.stringify(agyScript + '.cmd')};
        AntigravityDriver.prototype.getNpmShimInvocation = async (_, args) => ({
          command: ${JSON.stringify(process.execPath)}, commandArgs: [${JSON.stringify(agyScript)}, ...args],
        });
      }
    })()`);
    await app.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

    const click = (selector, label) => app.run(`[...document.querySelectorAll(${JSON.stringify(selector)})]
      .find(button => button.textContent.trim() === ${JSON.stringify(label)}).click()`);
    const card = task => `[...document.querySelectorAll('.agent-canvas-card-select')].find(button =>
      button.querySelector('strong').textContent === ${JSON.stringify(task)})`;
    const embedded = task => app.run(`Boolean((${card(task)})?.closest('.agent-canvas-card')
      .querySelector('.agent-canvas-chat .terminal-host .conversation-history'))`);
    const state = task => app.run(`${card(task)}?.querySelector('.agent-status').textContent`);
    const history = text => app.run(`document.querySelector('.conversation-history')?.textContent.includes(${JSON.stringify(text)})`);
    const fill = (selector, text) => app.run(`(() => {
      const input = document.querySelector(${JSON.stringify(selector)});
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, ${JSON.stringify(text)});
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    async function launch(title) {
      await fill('#session-task', title);
      await waitFor(async () => {
        if (await app.run('document.querySelector(".launch .primary:enabled") !== null')) return true;
        const reason = await app.run('document.querySelector(".launch-blocked-hint")?.textContent');
        throw new Error(`${title}: ${reason || 'lançamento indisponível'}`);
      });
      await app.run('document.querySelector(".launch .primary").click()');
      await waitFor(() => history(title));
    }

    await waitFor(() => app.run('Boolean(document.querySelector(".projects summary"))'));
    await app.run('document.querySelector(".projects summary").click(); document.querySelector(".projects-menu > button").click()');
    await waitFor(() => app.run('document.querySelector(".projects summary")?.textContent.includes("Projeto Canvas")'));
    assert.equal(await app.run('Boolean(document.querySelector(".terminal-toolbar .context-action"))'), false);
    assert.equal(await app.run('document.querySelector(".heading-actions").textContent.includes("Canvas")'), false);

    for (const driver of ['claude', 'codex', 'antigravity']) {
      const title = 'Sessão Canvas ' + driver;
      const task = 'scope-hold ' + driver;
      await click('.launch .switch button', 'Orquestrador');
      await app.run(`document.querySelector(".harness-logo.${driver}").closest("button").click()`);
      const request = driver === 'antigravity' ? title + '\napproval-test {"command":"mkdir test-example"}' : title;
      await launch(request);
      await app.run('document.querySelector(".terminal-delegate").click()');
      await waitFor(() => app.run('Boolean(document.querySelector(".delegate-dialog #session-task"))'));
      await launch(task);
      await click('.terminal-toolbar button', 'Canvas');
      await waitFor(async () => {
        if (await state(task) === 'Em execução') return true;
        const board = await app.run('document.querySelector(".canvas-workspace")?.innerText');
        throw new Error(`${task}: ${board}`);
      });
      assert(await app.run(`document.querySelectorAll('.agent-canvas-card').length === 2
        && Boolean(${card(title)}) && ${card(task)}.querySelector('.session-provider-icon.${driver}') !== null
        && document.querySelector('.terminal-mount').hidden
        && ${card(task)}.closest('.agent-canvas-card').getBoundingClientRect().width > 300`));
      assert(await embedded(task));
      await app.send('Page.bringToFront');
      await app.run(`${card(title)}.focus()`);
      assert(await app.run(`document.activeElement === ${card(title)}`));
      await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
      await app.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
      await waitFor(async () => {
        if (await history(title)) return true;
        const board = await app.run('document.querySelector(".agent-canvas")?.innerText');
        throw new Error(`${title}: ${board}`);
      });
      assert(await embedded(title));
      assert.equal(await embedded(task), false);
      await waitFor(() => state(title).then(status => status === 'Aguardando aprovação'));
      await click('.conversation-approval button', driver === 'codex' ? 'Negar' : 'Permitir uma vez');
      await waitFor(() => state(title).then(status => status === 'Disponível'));
      await fill('.orchestrator-composer textarea', 'force-urgent-turn canvas-' + driver);
      await waitFor(() => app.run('document.querySelector(".orchestrator-send:enabled") !== null'));
      await app.run('document.querySelector(".orchestrator-send").click()');
      await waitFor(() => history(`Resposta urgente (canvas-${driver}) por`));

      await app.run(`${card(task)}.click()`);
      await waitFor(() => history(task));
      assert(await embedded(task));
      assert.equal(await app.run('Boolean(document.querySelector(".orchestrator-composer"))'), false);
      await fs.writeFile(path.join(bin, 'release-scope-' + driver), '');
      await waitFor(() => history('Subagente de escopo liberado'));
      await waitFor(() => state(task).then(status => /Repasse|Concluído/.test(status ?? '')));
      assert(await embedded(task));
      await click('.agent-canvas-toolbar button', 'Voltar ao chat');
      await waitFor(() => app.run('document.activeElement.textContent.trim() === "Canvas" && !document.querySelector(".canvas-workspace")'));
      assert(await history(task));
      console.log(`${driver}: escopo, chat no cartão, aprovação, envio e repasse`);
    }

    await app.send('Emulation.setDeviceMetricsOverride', { width: 430, height: 720, deviceScaleFactor: 1, mobile: false });
    await click('.terminal-toolbar button', 'Canvas');
    await waitFor(() => embedded('scope-hold antigravity'));
    assert(await app.run(`(() => {
      const map = document.querySelector('.agent-canvas-viewport');
      return map.scrollWidth <= map.clientWidth && map.scrollHeight > map.clientHeight;
    })()`), 'O Canvas cabe na largura e tem rolagem vertical em janela estreita');
    await click('.agent-canvas-toolbar button', 'Voltar ao chat');
    await waitFor(() => app.run('document.activeElement.textContent.trim() === "Canvas" && !document.querySelector(".canvas-workspace")'));
  } finally {
    app?.close();
    main?.close();
    if (child && child.exitCode === null) child.kill();
    await fs.rm(temporary, { recursive: true, force: true, maxRetries: 5 });
  }
})().then(() => process.exit(0)).catch(error => { console.error(error); process.exit(1); });
