const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { windows, root, waitFor, client } = require('./helpers.cjs');

(async () => {
  const installed = process.argv.includes('--installed');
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
  let launches = 0;
  async function boot() {
    const executable = path.join(root, 'release', windows ? 'win-unpacked/Agent Arsenal.exe' : 'linux-unpacked/agent-arsenal');
    const args = ['--no-sandbox', '--disable-gpu', '--inspect=0', '--remote-debugging-port=0', '--user-data-dir=' + profile];
    const env = { ...process.env, CODEX_HOME: path.join(temporary, 'codex-home'), CLAUDE_CONFIG_DIR: path.join(temporary, 'claude-home') };
    const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path') ?? 'PATH';
    if (!installed) env[pathKey] = bin + path.delimiter + env[pathKey];
    const logPath = path.join(temporary, `app-${++launches}.log`);
    await fs.rm(path.join(profile, 'DevToolsActivePort'), { force: true });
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
      if (${windows && !installed}) {
        const { AntigravityDriver } = process.mainModule.require('./providers/registry.cjs');
        AntigravityDriver.prototype.detectBinaryPath = async () => ${JSON.stringify(agyScript + '.cmd')};
        AntigravityDriver.prototype.getNpmShimInvocation = async (_, args) => ({
          command: ${JSON.stringify(process.execPath)}, commandArgs: [${JSON.stringify(agyScript)}, ...args],
        });
      }
    })()`);
    await app.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  }

  try {
    await boot();

    const click = (selector, label) => waitFor(() => app.run(`(() => {
      const button = [...document.querySelectorAll(${JSON.stringify(selector)})]
        .find(item => item.textContent.trim() === ${JSON.stringify(label)});
      if (!button || button.disabled) return false;
      button.click();
      return true;
    })()`));
    const card = title => `[...document.querySelectorAll('.agent-canvas-card')].find(node =>
      node.getAttribute('aria-label') === ${JSON.stringify(title)})`;
    const action = (title, label) => app.run(`[...${card(title)}.querySelectorAll('button')]
      .find(button => button.textContent.trim() === ${JSON.stringify(label)}).click()`);
    const state = title => app.run(`${card(title)}?.querySelector('.agent-status').textContent`);
    const sessionId = title => app.run(`${card(title)}?.dataset.sessionId`);
    const geometry = title => app.run(`[${card(title)}?.getAttribute('style'),
      document.querySelector('.agent-canvas-world')?.style.transform]`);
    const history = text => app.run(`[...document.querySelectorAll('.agent-canvas-chat .conversation-history')]
      .some(history => history.textContent.includes(${JSON.stringify(text)}))`);
    const fill = (selector, text) => app.run(`(() => {
      const input = document.querySelector(${JSON.stringify(selector)});
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, ${JSON.stringify(text)});
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    const key = async (key, code, windowsVirtualKeyCode) => {
      await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode });
      await app.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode });
    };
    const dragHeader = async title => {
      const [x, y] = await app.run(`(() => {
        const rect = ${card(title)}.querySelector('.agent-canvas-card-select').getBoundingClientRect();
        return [rect.left + 20, rect.top + 12];
      })()`);
      await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
      await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x + 32, y: y + 24, button: 'left', buttons: 1 });
      await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x + 32, y: y + 24, button: 'left', buttons: 0, clickCount: 1 });
    };
    const send = async text => {
      await fill('.agent-canvas-chat .orchestrator-composer textarea', text);
      await waitFor(() => app.run('document.querySelector(".agent-canvas-chat .orchestrator-send:enabled") !== null'));
      await app.run('document.querySelector(".agent-canvas-chat .orchestrator-send").click()');
    };
    async function launch(kind, driver, title, options = {}) {
      if (options.point) {
        await app.run(`(() => {
          const board = document.querySelector('.agent-canvas-viewport');
          const rect = board.getBoundingClientRect();
          board.dispatchEvent(new MouseEvent('contextmenu', {
            bubbles: true, cancelable: true,
            clientX: rect.left + ${options.point.x}, clientY: rect.top + ${options.point.y},
          }));
        })()`);
      } else await click('.agent-canvas-toolbar button', 'Novo');
      await click('.agent-canvas-menu button', kind);
      await waitFor(() => app.run('Boolean(document.querySelector("dialog[open] .launch"))'));
      await app.run(`document.querySelector("dialog[open] .harness-logo.${driver}").closest("button").click()`);
      if (kind === 'Orquestrador') await app.run(`(() => {
        const control = document.querySelector('dialog .orchestrator-mode input');
        if (!control.checked) control.click();
      })()`);
      await fill('dialog[open] #session-task', options.prompt ?? title);
      await waitFor(async () => {
        if (await app.run('Boolean(document.querySelector("dialog[open] .launch .primary:enabled"))')) return true;
        throw new Error(await app.run('document.querySelector("dialog[open] .launch-blocked-hint")?.textContent'));
      });
      await app.run('document.querySelector("dialog[open] .launch .primary").click()');
      if (options.dropConfirmation) {
        await waitFor(() => app.run('document.querySelector("dialog[open] [role=alert]")?.textContent.includes("Confirmação simulada")'));
        await click('dialog[open] .launch .primary', 'Consultar lançamento');
      }
      await waitFor(async () => Boolean(await sessionId(title)) &&
        await app.run('!document.querySelector("dialog[open] .launch")'));
    }

    await waitFor(() => app.run('Boolean(document.querySelector(".projects summary"))'));
    await app.run('document.querySelector(".projects summary").click(); document.querySelector(".projects-menu > button").click()');
    await waitFor(() => app.run('document.querySelector(".projects summary")?.textContent.includes("Projeto Canvas")'));
    await click('.sidebar nav button', 'Canvas');
    await waitFor(() => app.run('Boolean(document.querySelector(".agent-canvas-toolbar .primary:enabled"))'));
    assert.equal(await app.run('document.querySelectorAll(".agent-canvas-card").length'), 0);

    if (installed) {
      const driver = process.argv.find(argument => argument.startsWith('--provider='))?.split('=')[1];
      assert(['claude', 'codex', 'antigravity'].includes(driver), 'Informe --provider=claude, codex ou antigravity');
      const title = 'Terminal interativo';
      await launch('Terminal', driver, title, { prompt: '' });
      const id = await sessionId(title);
      await waitFor(() => app.run(`window.arsenal.readAgentArchive(${JSON.stringify(project)}, 'geral', ${JSON.stringify(id)})
        .then(result => Boolean(result.output.trim()))`));
      await action(title, 'Encerrar sessão');
      await click('dialog[open] button', 'Encerrar sessão');
      await waitFor(() => app.run(`Boolean(${card(title)}?.querySelector('.archived-output'))`));
      console.log(`${driver}: CLI instalado abriu PTY no Canvas, produziu saída e encerrou`);
      return;
    }

    const launched = [];
    for (const driver of ['claude', 'codex', 'antigravity']) {
      const terminal = 'Terminal Canvas ' + driver;
      const title = 'Sessão Canvas ' + driver;
      const task = 'scope-hold ' + driver;
      await main.run(`(() => {
        const { ipcMain } = process.mainModule.require('electron');
        const original = ipcMain._invokeHandlers.get('session:launch');
        ipcMain.removeHandler('session:launch');
        ipcMain.handle('session:launch', async (event, options) => {
          const result = await original(event, options);
          ipcMain.removeHandler('session:launch');
          ipcMain.handle('session:launch', original);
          throw new Error('Confirmação simulada perdida depois do spawn.');
        });
      })()`);
      await launch('Terminal', driver, terminal, { dropConfirmation: true,
        point: driver === 'claude' ? { x: 108, y: 92 } : undefined });
      const terminalId = await sessionId(terminal);
      assert.equal(await app.run(`document.querySelectorAll('[data-session-id="${terminalId}"]').length`), 1);
      if (driver === 'claude') {
        const [style] = await geometry(terminal);
        assert.match(style, /left: 84px; top: 68px/);
      }
      await action(terminal, 'Focar terminal');
      await waitFor(() => app.run('document.activeElement.classList.contains("xterm-helper-textarea")'));
      await key('F6', 'F6', 117);
      assert(await app.run(`document.activeElement === ${card(terminal)}.querySelector('.agent-canvas-card-select')`));
      await action(terminal, 'Ocultar nó');
      await waitFor(async () => !(await sessionId(terminal)));
      await app.run('document.querySelector(".agent-canvas-folders button:last-child").click()');
      await waitFor(() => app.run('Boolean(document.querySelector("dialog[open]"))'));
      await app.run(`[...document.querySelectorAll('dialog[open] button')].find(button =>
        button.textContent.trim() === 'Restaurar todas').click()`);
      await waitFor(async () => await sessionId(terminal) === terminalId);

      await launch('Orquestrador', driver, title, {
        prompt: driver === 'antigravity' ? title + '\napproval-test {"command":"mkdir test-example"}' : title,
      });
      const parentId = await sessionId(title);
      launched.push({ driver, title, parentId });
      await click('.agent-canvas-folders button', title);
      await launch('Subagente', driver, task);
      const childId = await sessionId(task);
      assert.equal(await app.run('document.querySelectorAll(".agent-canvas-card").length'), 2);
      assert(await app.run(`Boolean(${card(task)}.querySelector('.session-provider-icon.${driver}'))`));
      const initialGeometry = await geometry(title);
      await dragHeader(title);
      await waitFor(async () => (await geometry(title))[0] !== initialGeometry[0]);
      const draggedGeometry = await geometry(title);
      await app.run(`${card(title)}.querySelector('.agent-canvas-resize').focus()`);
      await key('ArrowRight', 'ArrowRight', 39);
      await waitFor(async () => (await geometry(title))[0] !== draggedGeometry[0]);
      const beforeChat = await geometry(title);
      await action(title, 'Conversa');
      await waitFor(() => history(title));
      await waitFor(() => state(title).then(value => value === 'Aguardando aprovação'));
      await click('.agent-canvas-chat .conversation-approval button', driver === 'codex' ? 'Negar' : 'Permitir uma vez');
      await waitFor(() => state(title).then(value => value === 'Disponível'));
      await send('force-urgent-turn canvas-' + driver);
      await waitFor(() => history(`Resposta urgente (canvas-${driver}) por`));
      await send('question-test');
      await waitFor(() => state(title).then(value => value === 'Aguardando resposta'));
      await waitFor(() => app.run('Boolean(document.querySelector(".agent-canvas-chat .conversation-question input"))'));
      await app.run('document.querySelector(".agent-canvas-chat .conversation-question input").click()');
      await waitFor(() => app.run('Boolean(document.querySelector(".agent-canvas-chat .conversation-question button[type=submit]:enabled"))'));
      await app.run('document.querySelector(".agent-canvas-chat .conversation-question button[type=submit]").click()');
      await waitFor(() => state(title).then(value => value === 'Disponível'));

      await app.run('document.querySelector(".agent-canvas-conversation-resize").focus()');
      await key('ArrowLeft', 'ArrowLeft', 37);
      await app.run('document.querySelector("[aria-label=\\"Fechar conversa\\"]").click()');
      assert.deepEqual(await geometry(title), beforeChat);
      assert(await app.run(`${card(title)}.contains(document.activeElement)`));

      await click('.agent-canvas-folders button', 'Terminais independentes');
      assert.equal(await sessionId(terminal), terminalId);
      assert.equal(await sessionId(title), undefined);
      await fs.writeFile(path.join(bin, 'release-scope-' + driver), '');
      await waitFor(() => app.run(`window.arsenal.readAgentArchive(${JSON.stringify(project)}, 'geral', ${JSON.stringify(childId)})
        .then(result => result.output.includes('Subagente de escopo liberado') || result.result.includes('Subagente de escopo liberado'))`));
      await click('.agent-canvas-folders button', title);
      assert.equal(await sessionId(title), parentId);
      assert.equal(await sessionId(task), childId);
      await action(task, 'Conversa');
      await waitFor(() => history('Subagente de escopo liberado'));
      await waitFor(() => state(task).then(value => /Repasse|Concluído/.test(value ?? '')));
      assert.equal(await app.run('Boolean(document.querySelector(".agent-canvas-chat .orchestrator-composer"))'), false);
      await click('.agent-canvas-folders button', 'Todas as instâncias');
      await waitFor(async () => await sessionId(title) === parentId && await sessionId(task) === childId);
      console.log(`${driver}: lançamento, recuperação da confirmação, PTY, pastas, chat e repasse`);
    }

    const narrowTitle = 'Sessão Canvas antigravity';
    await app.send('Emulation.setDeviceMetricsOverride', { width: 540, height: 720, deviceScaleFactor: 1, mobile: false });
    const beforeOverlay = await geometry(narrowTitle);
    await action(narrowTitle, 'Conversa');
    await waitFor(() => app.run('Boolean(document.querySelector(".agent-canvas-conversation"))'));
    assert(await app.run(`(() => {
      const panel = document.querySelector('.agent-canvas-conversation');
      return getComputedStyle(panel).position === 'absolute' && panel.getBoundingClientRect().right <= innerWidth;
    })()`));
    await key('Escape', 'Escape', 27);
    assert.deepEqual(await geometry(narrowTitle), beforeOverlay);
    assert(await app.run(`${card(narrowTitle)}.contains(document.activeElement)`));

    const hiddenTerminal = 'Terminal Canvas antigravity';
    const hiddenId = await sessionId(hiddenTerminal);
    await action(hiddenTerminal, 'Ocultar nó');
    await waitFor(async () => !(await sessionId(hiddenTerminal)));
    await app.run(`document.querySelector('[aria-label="Aumentar zoom"]').click()`);
    await app.run('document.querySelector(".agent-canvas-viewport").focus()');
    await key('ArrowLeft', 'ArrowLeft', 37);
    const savedGeometry = await geometry(narrowTitle);
    const savedSession = await sessionId(narrowTitle);
    const exited = once(child, 'exit', { signal: AbortSignal.timeout(20000) });
    await main.run('setTimeout(() => process.mainModule.require("electron").app.quit(), 10); true');
    app.close();
    main.close();
    await exited;
    await boot();
    await waitFor(() => app.run('document.querySelector(".projects summary")?.textContent.includes("Projeto Canvas")'));
    await click('.sidebar nav button', 'Canvas');
    await waitFor(async () => await sessionId(narrowTitle) === savedSession);
    assert.deepEqual(await geometry(narrowTitle), savedGeometry);
    assert.equal(await sessionId(hiddenTerminal), undefined);
    assert.equal(await app.run('Boolean(document.querySelector(".agent-canvas-terminal"))'), false);
    for (const { driver, title, parentId } of launched) {
      await action(title, 'Conversa');
      await waitFor(() => history(`Resposta urgente (canvas-${driver}) por`));
      assert.equal(await app.run('Boolean(document.querySelector(".agent-canvas-chat .orchestrator-composer"))'), false);
      await click('.agent-canvas-chat .terminal-actions button', 'Reabrir com memória');
      await waitFor(() => app.run('Boolean(document.querySelector(".agent-canvas-chat .orchestrator-composer"))'));
      assert.equal(await sessionId(title), parentId);
      await app.run(`document.querySelector('[aria-label="Fechar conversa"]').click()`);
    }
    assert.equal(await sessionId(narrowTitle), savedSession);
    assert.deepEqual(await geometry(narrowTitle), savedGeometry);
    assert.equal(await sessionId(hiddenTerminal), undefined);
    assert(hiddenId);

  } finally {
    app?.close();
    main?.close();
    if (child && child.exitCode === null) child.kill();
    await fs.rm(temporary, { recursive: true, force: true, maxRetries: 5 });
  }
})().then(() => process.exit(0)).catch(error => { console.error(error); process.exit(1); });
