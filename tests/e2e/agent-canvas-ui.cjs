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
    const port = await waitFor(async () => {
      try {
        return (await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0];
      } catch (error) {
        const log = await fs.readFile(logPath, 'utf8');
        throw new Error(error.message + '\n' + log);
      }
    });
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
    const more = async title => {
      await app.run(`${card(title)}.querySelector('.canvas-more summary').click()`);
      assert(await app.run(`${card(title)}.querySelector('.canvas-more').open`));
    };
    const action = async (title, label) => {
      if (['Ocultar nó', 'Encerrar sessão'].includes(label)) await more(title);
      await app.run(`[...${card(title)}.querySelectorAll('button')]
        .find(button => button.textContent.trim() === ${JSON.stringify(label)}).click()`);
    };
    const tool = label => app.run(`document.querySelector('.canvas-dock [aria-label="${label}"]').click()`);
    const focusCard = title => app.run(`${card(title)}.querySelector('.canvas-expand').click()`);
    const state = title => app.run(`${card(title)}?.querySelector('.agent-status').textContent`);
    const sessionId = title => app.run(`${card(title)}?.dataset.sessionId`);
    const removed = (title, id) => waitFor(async () => !(await sessionId(title)) &&
      await app.run(`window.arsenal.readAgentArchive(${JSON.stringify(project)}, 'geral', ${JSON.stringify(id)})
        .then(() => false, error => error.message.includes('Agente não encontrado'))`));
    const geometry = title => app.run(`[${card(title)}?.getAttribute('style'),
      document.querySelector('.agent-canvas-world')?.style.transform]`);
    const rename = async (title, replacement, keyboard = false) => {
      const id = await sessionId(title);
      const row = `document.querySelector('[data-sidebar-session-id="${id}"]')`;
      assert(await app.run(`Boolean(${row}) && !${card(title)}.querySelector('[aria-label="Renomear sessão"]')`));
      if (keyboard) {
        await app.run(`${row}.focus()`);
        await key('ContextMenu', 'ContextMenu', 93);
        await waitFor(() => app.run('document.activeElement.matches(".agent-canvas-sidebar-menu [role=menuitem]")'));
        await key('Escape', 'Escape', 27);
        assert(await app.run(`document.activeElement === ${row} && !document.querySelector('.agent-canvas-sidebar-menu')`));
        await key('ContextMenu', 'ContextMenu', 93);
      } else {
        await app.run(`${row}.dispatchEvent(new MouseEvent('contextmenu', {
          bubbles: true, cancelable: true, button: 2, clientX: 120, clientY: innerHeight - 1,
        }))`);
      }
      await waitFor(() => app.run(`(() => {
        const menu = document.querySelector('.agent-canvas-sidebar-menu');
        const bounds = menu?.getBoundingClientRect();
        return menu?.getAttribute('aria-label') === ${JSON.stringify(title)}
          && bounds.bottom <= innerHeight && bounds.right <= innerWidth;
      })()`));
      await click('.agent-canvas-sidebar-menu button', 'Renomear sessão');
      await waitFor(() => app.run('document.activeElement.matches("dialog[open] input")'));
      assert.equal(await app.run('document.activeElement.value'), title);
      await app.run(`(() => {
        const input = document.activeElement;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(replacement)});
        input.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await click('dialog[open] button', 'Salvar título');
      await waitFor(async () => await sessionId(replacement) === id);
      assert(await app.run(`document.activeElement === ${row}`));
    };
    const history = text => app.run(`[...document.querySelectorAll('.agent-canvas-chat .conversation-history')]
      .some(history => history.textContent.includes(${JSON.stringify(text)}))`);
    const fill = (selector, text) => app.run(`(() => {
      const input = document.querySelector(${JSON.stringify(selector)});
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, ${JSON.stringify(text)});
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    const key = async (key, code, windowsVirtualKeyCode) => {
      await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode, ...(key === 'Enter' ? { text: '\r' } : {}) });
      await app.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode });
    };
    const shortcut = async (key, modifiers) => {
      const event = { key, code: 'Key' + key.toUpperCase(), windowsVirtualKeyCode: key.toUpperCase().charCodeAt(0), modifiers };
      await app.send('Input.dispatchKeyEvent', { ...event, type: 'keyDown' });
      await app.send('Input.dispatchKeyEvent', { ...event, type: 'keyUp' });
    };
    const mainSidebar = 'document.querySelector("#workspace-sidebar")';
    const mainToggle = 'document.querySelector(".workspace-sidebar-toggle")';
    async function zoomTo(detail, action) {
      for (let i = 0; i < 14 && await app.run('document.querySelector(".agent-canvas-world").dataset.detail') !== detail; i++) {
        await tool(action);
      }
      assert.equal(await app.run('document.querySelector(".agent-canvas-world").dataset.detail'), detail);
    }
    const drag = async (x, y, dx, dy, preview = async () => {}) => {
      await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', buttons: 1, x, y, clickCount: 1 });
      try {
        await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', button: 'left', buttons: 1, x: x + dx, y: y + dy });
        await preview();
      } finally {
        await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', buttons: 0, x: x + dx, y: y + dy, clickCount: 1 });
      }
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
      if (options.area) {
        await click('.canvas-action-menu button', 'Nova sessão nesta área');
      } else if (options.point) {
        await app.run(`(() => {
          const board = document.querySelector('.agent-canvas-viewport');
          const rect = board.getBoundingClientRect();
          board.dispatchEvent(new MouseEvent('contextmenu', {
            bubbles: true, cancelable: true,
            clientX: rect.left + ${options.point.x}, clientY: rect.top + ${options.point.y},
          }));
        })()`);
        await click('.canvas-action-menu button', 'Nova sessão');
      } else await click('.agent-canvas-toolbar button', 'Novo');
      await waitFor(() => app.run('Boolean(document.querySelector("dialog[open] .launch"))'));
      assert.equal(await app.run('document.querySelector("dialog[open] .ui-modal-heading h2").textContent'), 'Nova sessão');
      assert.equal(await app.run('Boolean(document.querySelector(".agent-canvas-menu"))'), false);
      await click('dialog[open] [aria-label="Tipo de sessão"] button', kind);
      assert.equal(await app.run('document.querySelector(\'dialog[open] [aria-label="Tipo de sessão"] [aria-pressed="true"]\').textContent'), kind);
      await app.run(`document.querySelector("dialog[open] .harness-logo.${driver}").closest("button").click()`);
      if (options.parentId) await app.run(`(() => {
        const parent = document.querySelector('#parent-agent');
        parent.value = ${JSON.stringify(options.parentId)};
        parent.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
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
      if (kind === 'Terminal') {
        assert(await app.run(`!${card(title)}.querySelector('.agent-canvas-chat')
          && !${card(title)}.querySelector('.agent-canvas-output').hidden`));
      } else {
        await waitFor(() => app.run(`(() => {
          const node = ${card(title)};
          const chat = node?.querySelector('.agent-canvas-chat');
          return chat?.getBoundingClientRect().height > 0 && node.querySelector('.agent-canvas-output').hidden
            && Boolean(chat.querySelector('${kind === 'Orquestrador' ? '.orchestrator-composer' : '.conversation-history'}'));
        })()`));
      }
    }

    await waitFor(() => app.run('Boolean(document.querySelector(".projects summary"))'));
    await app.run('document.querySelector(".projects summary").click(); document.querySelector(".projects-menu > button").click()');
    await waitFor(() => app.run('document.querySelector(".projects summary")?.textContent.includes("Projeto Canvas")'));
    await click('.sidebar nav button', 'Canvas');
    await waitFor(() => app.run('Boolean(document.querySelector(".agent-canvas-toolbar .agent-canvas-tools > button:first-child:enabled"))'));
    assert.equal(await app.run('document.querySelectorAll(".agent-canvas-card").length'), 0);
    await waitFor(() => app.run('!!document.querySelector(".agent-canvas-empty .primary:enabled")'));
    assert.equal(await app.run('document.querySelector(".agent-canvas-toolbar .agent-canvas-tools > button:first-child").textContent.trim()'), 'Novo');
    await app.run('document.querySelector(".agent-canvas-toolbar .agent-canvas-tools > button:first-child").focus()');
    await key('Enter', 'Enter', 13);
    await waitFor(() => app.run('Boolean(document.querySelector("dialog[open] .launch"))'));
    assert(await app.run(`Array.from(document.querySelectorAll('dialog[open] [aria-label="Tipo de sessão"] button'))
      .some(button => button.textContent === 'Subagente' && button.disabled)`));
    await fill('dialog[open] #session-task', 'Rascunho preservado');
    await click('dialog[open] [aria-label="Tipo de sessão"] button', 'Terminal');
    assert.equal(await app.run('document.querySelector("dialog[open] #session-task").value'), 'Rascunho preservado');
    await key('Escape', 'Escape', 27);
    await waitFor(() => app.run('!document.querySelector("dialog[open]") && document.activeElement.matches(".agent-canvas-toolbar .agent-canvas-tools > button:first-child")'));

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
      let task = 'scope-hold ' + driver;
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
      const detail = '. ' + 'Guarde todos os detalhes no histórico da sessão. '.repeat(4);
      await launch('Terminal', driver, terminal, { dropConfirmation: true, prompt: terminal + detail,
        point: driver === 'claude' ? { x: 108, y: 92 } : undefined });
      const terminalId = await sessionId(terminal);
      assert.equal(await app.run(`document.querySelectorAll('[data-session-id="${terminalId}"]').length`), 1);
      if (driver === 'claude') {
        const [style] = await geometry(terminal);
        assert.match(style, /left: 84px; top: 68px/);
      }
      await action(terminal, 'Focar terminal');
      await waitFor(() => app.run('document.activeElement.classList.contains("xterm-helper-textarea")'));
      await shortcut('b', 2);
      assert.equal(await app.run(`${mainSidebar}.hidden`), false);
      await key('F6', 'F6', 117);
      assert(await app.run(`document.activeElement === ${card(terminal)}.querySelector('.agent-canvas-card-select')`));
      const availableWidth = await app.run('document.querySelector(".agent-canvas-viewport").clientWidth');
      await shortcut('b', 2);
      assert(await app.run(`${mainSidebar}.hidden && ${mainToggle}.getAttribute('aria-expanded') === 'false'
        && document.querySelector('.agent-canvas-viewport').clientWidth > ${availableWidth}
        && document.querySelector('.agent-canvas-sidebar').getBoundingClientRect().width > 0`));
      await app.run(`${mainToggle}.focus()`);
      await key('Enter', 'Enter', 13);
      assert(await app.run(`!${mainSidebar}.hidden && document.activeElement === ${mainToggle}`));
      await action(terminal, 'Ocultar nó');
      await waitFor(async () => !(await sessionId(terminal)));
      await app.run('document.querySelector(".agent-canvas-sidebar .canvas-hidden").click()');
      await waitFor(() => app.run('Boolean(document.querySelector("dialog[open]"))'));
      await app.run(`[...document.querySelectorAll('dialog[open] button')].find(button =>
        button.textContent.trim() === 'Restaurar todas').click()`);
      await waitFor(async () => await sessionId(terminal) === terminalId);

      await launch('Orquestrador', driver, 'Nova conversa', { prompt: '' });
      const blankId = await sessionId('Nova conversa');
      assert(await app.run(`${card('Nova conversa')}.querySelector('.orchestrator-composer textarea').value === ''`));
      await more('Nova conversa');
      await app.run(`${card('Nova conversa')}.querySelector('.session-delete').click()`);
      await click('dialog[open].session-delete-dialog button', 'Excluir permanentemente');
      await removed('Nova conversa', blankId);

      await launch('Orquestrador', driver, title, {
        prompt: title + detail + (driver === 'antigravity' ? '\napproval-test {"command":"mkdir test-example"}' : ''),
      });
      const parentId = await sessionId(title);
      await click('.agent-canvas-folders button', 'Terminais independentes');
      assert.equal(await sessionId(title), undefined);
      await app.run('document.querySelector(".canvas-inbox summary").click()');
      await waitFor(() => app.run(`[...document.querySelectorAll('.canvas-inbox button')].some(button =>
        button.textContent.includes(${JSON.stringify(title)}) && button.getBoundingClientRect().width > 0)`));
      await app.run(`[...document.querySelectorAll('.canvas-inbox button')].find(button =>
        button.textContent.includes(${JSON.stringify(title)})).click()`);
      await waitFor(() => app.run(`Boolean(${card(title)}?.querySelector('.conversation-approval'))`));
      const anchor = { x: 2000, y: 1200, width: 420, height: 285 };
      const parentMember = await app.run(`${card(title)}.dataset.logicalId`);
      const folderLayout = { camera: { x: 24 - anchor.x, y: 24 - anchor.y, zoom: 1 }, nodes: { [parentMember]: anchor } };
      const folderKey = 'arsenal-canvas-v1:' + JSON.stringify([project, 'geral', parentId]);
      await app.run(`localStorage.setItem(${JSON.stringify(folderKey)}, ${JSON.stringify(JSON.stringify(folderLayout))})`);
      await click('.agent-canvas-folders button', title);
      const cardPosition = name => app.run(`(() => {
        const style = ${card(name)}.style;
        return [parseFloat(style.left), parseFloat(style.top)];
      })()`);
      assert.deepEqual(await cardPosition(title), [anchor.x, anchor.y]);
      await launch('Subagente', driver, task);
      assert.deepEqual(await cardPosition(task), [anchor.x + anchor.width + 48, anchor.y]);
      assert(await app.run(`Boolean(${card(title)}.querySelector('.agent-canvas-chat'))`));
      await action(title, 'Fechar conversa');
      const childId = await sessionId(task);
      const parentRow = `document.querySelector('[data-sidebar-session-id="${parentId}"]')`;
      const childRow = `document.querySelector('[data-sidebar-session-id="${childId}"]')`;
      const toggle = `${parentRow}.parentElement.querySelector('.canvas-toggle')`;
      assert(await app.run(`${parentRow}.title.includes('${driver}') && ${childRow}.closest('.agent-canvas-folder-sessions') !== null`));
      await app.run(`${toggle}.click()`);
      await waitFor(() => app.run(`!${childRow}`));
      await app.run(`${toggle}.click()`);
      await waitFor(() => app.run(`Boolean(${childRow})`));
      await app.run(`${parentRow}.parentElement.querySelector('.canvas-more').click()`);
      await click('.agent-canvas-sidebar-menu button', 'Fixar sessão');
      await waitFor(() => app.run(`${parentRow}.closest('.canvas-section').querySelector('summary').textContent === 'Fixadas'`));
      await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'k', code: 'KeyK', windowsVirtualKeyCode: 75, modifiers: 2 });
      await app.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'k', code: 'KeyK', windowsVirtualKeyCode: 75 });
      assert(await app.run('document.activeElement.matches(".canvas-search input")'));
      await app.send('Input.insertText', { text: task.toUpperCase() });
      await waitFor(() => app.run(`Boolean(${childRow}) && !document.querySelector('[data-sidebar-session-id="${terminalId}"]')`));
      await key('Escape', 'Escape', 27);
      await waitFor(() => app.run(`Boolean(document.querySelector('[data-sidebar-session-id="${terminalId}"]'))`));
      const sidebarWidth = () => app.run('document.querySelector(".agent-canvas-sidebar").offsetWidth');
      const beforeWidth = await sidebarWidth();
      await app.run('document.querySelector(".canvas-resizer").focus()');
      await key('ArrowRight', 'ArrowRight', 39);
      assert.equal(await sidebarWidth(), beforeWidth + 12);
      await key('ArrowLeft', 'ArrowLeft', 37);
      assert.equal(await sidebarWidth(), beforeWidth);
      await app.run(`${childRow}.focus()`);
      assert.equal(await app.run('document.querySelectorAll(".agent-canvas-card").length'), 2);
      assert(await app.run(`Boolean(${card(task)}.querySelector('.session-provider-icon.${driver}'))`));
      await waitFor(() => app.run('Boolean(document.querySelector(".canvas-edges [data-highlight] .canvas-flow"))'));
      await waitFor(() => app.run(`(() => {
        const board = document.querySelector('.agent-canvas-viewport').getBoundingClientRect();
        return ${card(title)}.getBoundingClientRect().left >= board.left && ${card(task)}.getBoundingClientRect().right <= board.right;
      })()`));
      const original = await geometry(title);
      await app.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
      assert(await app.run(`['.canvas-flow', '.agent-canvas-card[data-tone="running"] .agent-status i']
        .every(selector => getComputedStyle(document.querySelector(selector)).animationName === 'none')`));
      await app.send('Emulation.setEmulatedMedia', { features: [] });
      await tool('Organizar por equipe');
      await waitFor(async () => (await geometry(task))[0].includes('left: 532px'));
      await tool('Desfazer organização');
      assert.deepEqual(await geometry(title), original);
      for (let i = 0; i < 4; i++) await tool('Diminuir zoom');
      assert(await app.run(`Boolean(${card(task)}.querySelector('.canvas-summary'))`));
      const summaryMetrics = await app.run(`(() => {
        const node = ${card(title)};
        const heading = node.querySelector('.agent-canvas-card-select strong');
        const status = node.querySelector('.agent-status');
        return { width: heading.clientWidth, text: heading.scrollWidth, height: heading.clientHeight, lines: heading.scrollHeight,
          gap: status.getBoundingClientRect().top - heading.getBoundingClientRect().bottom,
          font: parseFloat(getComputedStyle(node.querySelector('.canvas-summary p')).fontSize) };
      })()`);
      assert(summaryMetrics.text <= summaryMetrics.width && summaryMetrics.lines <= summaryMetrics.height &&
        summaryMetrics.gap >= 0 && summaryMetrics.font >= 19,
        driver + ' ' + JSON.stringify(summaryMetrics));
      await more(task);
      assert(await app.run(`${card(task)}.querySelector('.canvas-more[open] .session-delete').getBoundingClientRect().width > 0`));
      await app.run(`${card(task)}.querySelector('.canvas-more summary').click()`);
      for (let i = 0; i < 3; i++) await tool('Diminuir zoom');
      assert.equal(await app.run('document.querySelector(".agent-canvas-world").dataset.detail'), 'mini');
      const overview = await geometry(task);
      await focusCard(task);
      await waitFor(() => app.run(`${card(task)}.hasAttribute('data-maximized') && document.activeElement.matches('.canvas-expand')`));
      await waitFor(() => app.run(`${card(task)}.querySelector('.agent-canvas-chat .conversation-history') !== null
        && ${card(task)}.querySelector('.agent-canvas-output').hidden`));
      await key('Escape', 'Escape', 27);
      await waitFor(() => app.run('!document.querySelector("[data-maximized]")'));
      assert.deepEqual(await geometry(task), overview);
      await app.run(`${childRow}.parentElement.querySelector('.canvas-more').click()`);
      await click('.agent-canvas-sidebar-menu button', 'Focar sessão');
      await waitFor(() => app.run(`(() => {
        const board = document.querySelector('.agent-canvas-viewport').getBoundingClientRect();
        const rect = ${card(task)}.getBoundingClientRect();
        return Math.abs(rect.left + rect.right - board.left - board.right) < 2;
      })()`));
      assert.equal((await geometry(task))[0], overview[0]);
      assert(await app.run(`!${card(task)}.hasAttribute('data-maximized') && document.querySelector('.agent-canvas-world').dataset.detail === 'mini'`));
      assert.equal(await app.run('document.activeElement.dataset.sidebarSessionId'), childId);
      await zoomTo('full', 'Aumentar zoom');
      await click('.agent-canvas-folders button', title);
      await waitFor(() => app.run(`(() => {
        const board = document.querySelector('.agent-canvas-viewport').getBoundingClientRect();
        const rect = ${card(title)}.getBoundingClientRect();
        return Math.abs(rect.left + rect.right - board.left - board.right) < 2;
      })()`));
      assert.equal(await app.run('document.activeElement.dataset.sidebarSessionId'), parentId);
      const initialGeometry = await geometry(title);
      await dragHeader(title);
      await waitFor(async () => (await geometry(title))[0] !== initialGeometry[0]);
      const draggedGeometry = await geometry(title);
      await app.run(`${card(title)}.querySelector('.agent-canvas-resize').focus()`);
      await key('ArrowRight', 'ArrowRight', 39);
      await waitFor(async () => (await geometry(title))[0] !== draggedGeometry[0]);
      const draggedSize = (await geometry(title))[0];
      await waitFor(() => app.run('Boolean(document.querySelector(".canvas-inbox summary[data-waiting]"))'));
      await app.run('document.querySelector(".canvas-inbox summary").click()');
      await waitFor(() => app.run(`[...document.querySelectorAll('.canvas-inbox button')].some(button =>
        button.textContent.includes(${JSON.stringify(title)}) && button.textContent.includes('Aguardando aprovação'))`));
      await app.run(`[...document.querySelectorAll('.canvas-inbox button')].find(button =>
        button.textContent.includes(${JSON.stringify(title)})).click()`);
      await waitFor(() => history(title));
      let beforeChat = await geometry(title);
      assert.equal(beforeChat[0], draggedSize);
      await focusCard(title);
      await waitFor(() => app.run('document.activeElement.matches(".canvas-expand")'));
      await key('Escape', 'Escape', 27);
      await waitFor(() => app.run('!document.querySelector("[data-maximized]")'));
      assert.deepEqual(await geometry(title), beforeChat);
      assert(await app.run(`${card(title)}.querySelector('.agent-canvas-chat .conversation-history')
        && ${card(title)}.querySelector('.agent-canvas-chat .orchestrator-composer')
        && !document.querySelector('.agent-canvas-conversation')`));
      await app.run(`${card(task)}.querySelector('.agent-canvas-card-select').click()`);
      assert(await app.run(`Boolean(${card(title)}.querySelector('.agent-canvas-chat') && ${card(task)}.querySelector('.agent-canvas-chat'))`));
      await action(task, 'Fechar conversa');
      await waitFor(() => app.run(`Boolean(${card(title)}.querySelector('.agent-canvas-chat') && !${card(task)}.querySelector('.agent-canvas-chat'))`));
      await waitFor(() => state(title).then(value => value === 'Aguardando aprovação'));
      await click('.agent-canvas-chat .conversation-approval button', driver === 'codex' ? 'Negar' : 'Permitir uma vez');
      await waitFor(() => state(title).then(value => value === 'Disponível'));
      await send('force-urgent-turn **pronto** `canvas-' + driver + '`');
      const response = `Resposta urgente (pronto canvas-${driver}) por`;
      await waitFor(() => history(response));
      await waitFor(() => state(title).then(value => value === 'Disponível'));
      for (let i = 0; i < 10 && await app.run('document.querySelector(".agent-canvas-world").dataset.detail === "full"'); i++) {
        await tool('Diminuir zoom');
      }
      assert.equal(await app.run('document.querySelector(".agent-canvas-world").dataset.detail'), 'summary');
      await waitFor(() => app.run(`(() => {
        const preview = ${card(title)}.querySelector('.canvas-chat-activity');
        const body = preview?.querySelector('.canvas-activity-body .conversation-markdown.compact');
        const footer = ${card(title)}.querySelector('.canvas-summary-footer');
        return preview?.querySelector('.canvas-activity-head svg')
          && body?.querySelector('strong')?.textContent === 'pronto'
          && body?.querySelector('code')?.textContent === ${JSON.stringify('canvas-' + driver)}
          && body?.querySelector('p')?.textContent.includes(${JSON.stringify(response)})
          && preview.getBoundingClientRect().height > 20
          && footer && footer.getBoundingClientRect().top >= preview.getBoundingClientRect().bottom - 1;
      })()`));
      assert.notEqual(
        await app.run(`${card(title)}.querySelector('.canvas-summary-task')?.textContent?.trim()`),
        await state(title),
      );
      for (let i = 0; i < 10 && await app.run('document.querySelector(".agent-canvas-world").dataset.detail !== "full"'); i++) {
        await tool('Aumentar zoom');
      }
      await send('usage-first');
      await waitFor(() => state(title).then(value => value === 'Disponível'));
      await zoomTo('summary', 'Diminuir zoom');
      await waitFor(() => app.run(`(() => {
        const pill = ${card(title)}.querySelector('.canvas-token-pill');
        const bar = ${card(title)}.querySelector('.canvas-token-bar');
        return pill && pill.textContent.includes('∑') && pill.textContent.includes('↓') && pill.textContent.includes('↑') && Boolean(bar);
      })()`));
      await app.run(`${card(title)}.querySelector('.canvas-token-pill').click()`);
      await waitFor(() => app.run('Boolean(document.querySelector("dialog[open].token-usage-modal"))'));
      await key('Escape', 'Escape', 27);
      await waitFor(() => app.run('!document.querySelector("dialog[open].token-usage-modal")'));
      for (let i = 0; i < 10 && await app.run('document.querySelector(".agent-canvas-world").dataset.detail !== "full"'); i++) {
        await tool('Aumentar zoom');
      }
      beforeChat = await geometry(title);
      await send('question-test');
      await waitFor(() => state(title).then(value => value === 'Aguardando resposta'));
      assert.equal(await app.run(`${card(title)}.dataset.tone`), 'question');
      assert(await app.run(`document.querySelector('.canvas-inbox').textContent.includes('Aguardando resposta')`));
      await waitFor(() => app.run('Boolean(document.querySelector(".agent-canvas-chat .conversation-question input"))'));
      await app.run('document.querySelector(".agent-canvas-chat .conversation-question input").click()');
      await waitFor(() => app.run('Boolean(document.querySelector(".agent-canvas-chat .conversation-question button[type=submit]:enabled"))'));
      await app.run('document.querySelector(".agent-canvas-chat .conversation-question button[type=submit]").click()');
      await waitFor(() => state(title).then(value => value === 'Disponível'));

      await app.run(`${card(title)}.querySelector('.agent-canvas-resize').focus()`);
      await key('ArrowLeft', 'ArrowLeft', 37);
      await waitFor(async () => (await geometry(title))[0] !== beforeChat[0]);
      assert(await app.run(`${card(title)}.contains(document.querySelector('.agent-canvas-chat'))`));
      await key('ArrowRight', 'ArrowRight', 39);
      await waitFor(async () => (await geometry(title))[0] === beforeChat[0]);
      await fill('.agent-canvas-chat .orchestrator-composer textarea', 'Rascunho do nó');
      await app.run(`document.querySelector('.agent-canvas-chat [aria-label="Saída do CLI"]').click()`);
      await waitFor(() => app.run(`${card(title)}.contains(document.activeElement)
        && document.activeElement.classList.contains('xterm-helper-textarea') && !document.querySelector('.agent-canvas-chat')`));
      await focusCard(title);
      await waitFor(() => app.run(`${card(title)}.hasAttribute('data-maximized')
        && Boolean(${card(title)}.querySelector('.agent-canvas-chat .conversation-history'))`));
      await key('Escape', 'Escape', 27);
      await waitFor(() => app.run('!document.querySelector("[data-maximized]")'));
      await waitFor(() => app.run(`document.querySelector('.agent-canvas-chat .orchestrator-composer textarea')?.value === 'Rascunho do nó'`));
      await fill('.agent-canvas-chat .orchestrator-composer textarea', '');
      await action(title, 'Fechar conversa');
      assert.deepEqual(await geometry(title), beforeChat);
      assert(await app.run(`${card(title)}.contains(document.activeElement)`));

      await click('.agent-canvas-folders button', 'Terminais independentes');
      assert.equal(await sessionId(terminal), terminalId);
      await rename(terminal, 'Shell Canvas ' + driver, true);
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
      const renamedTask = 'Subagente Canvas ' + driver;
      await rename(task, renamedTask);
      task = renamedTask;
      for (let i = 0; i < 10 && await app.run('document.querySelector(".agent-canvas-world").dataset.detail !== "summary"'); i++) {
        await tool('Diminuir zoom');
      }
      assert.equal(await app.run('document.querySelector(".agent-canvas-world").dataset.detail'), 'summary');
      await more(task);
      const deleteButton = `${card(task)}.querySelector('.session-delete')`;
      await app.run(`${deleteButton}.focus()`);
      await key('Enter', 'Enter', 13);
      await waitFor(() => app.run('document.activeElement.textContent === "Cancelar" && Boolean(document.querySelector("dialog[open].session-delete-dialog"))'));
      await key('Escape', 'Escape', 27);
      await waitFor(() => app.run(`document.activeElement === ${deleteButton}`));
      assert.equal(await sessionId(task), childId);
      await key('Enter', 'Enter', 13);
      await click('dialog[open].session-delete-dialog button', 'Excluir permanentemente');
      await removed(task, childId);
      for (let i = 0; i < 10 && await app.run('document.querySelector(".agent-canvas-world").dataset.detail !== "full"'); i++) {
        await tool('Aumentar zoom');
      }
      await click('.agent-canvas-folders button', 'Todas as instâncias');
      await waitFor(async () => await sessionId(title) === parentId);
      const customTitle = 'Mapa de agentes ' + driver;
      await rename(title, customTitle);
      assert.equal(await sessionId(customTitle), parentId);
      assert(await app.run(`Array.from(document.querySelectorAll('.agent-canvas-folder')).some(button =>
        button.textContent.trim() === ${JSON.stringify(customTitle)} && getComputedStyle(button.querySelector('span')).whiteSpace === 'nowrap')`));
      const areaName = 'Equipe ' + driver;
      const areaButton = `[...document.querySelectorAll('[data-area-drop]')].find(button => button.title === ${JSON.stringify(areaName)})`;
      const areaNode = `document.querySelector('.canvas-area[data-area-id="' + ${areaButton}.dataset.areaDrop + '"]')`;
      const allLayout = `JSON.parse(localStorage.getItem('arsenal-canvas-v1:' + JSON.stringify([${JSON.stringify(project)}, 'geral', 'all'])))`;
      const member = await app.run(`${card(customTitle)}.dataset.logicalId`);
      const shell = 'Shell Canvas ' + driver;
      const shellMember = await app.run(`${card(shell)}.dataset.logicalId`);
      await app.run(`${card(customTitle)}.querySelector('.agent-canvas-card-select').click()`);
      await app.run(`${card(shell)}.querySelector('.agent-canvas-card-select').dispatchEvent(new MouseEvent('click', {
          bubbles: true, ctrlKey: true, detail: 1,
        }));
        document.querySelector('.agent-canvas-viewport').focus()`);
      await shortcut('g', 2);
      await waitFor(() => app.run('document.activeElement.getAttribute("aria-label") === "Nome da área"'));
      await app.send('Input.insertText', { text: areaName });
      await key('Enter', 'Enter', 13);
      const savedArea = () => app.run(`${allLayout}.areas.find(area => area.name === ${JSON.stringify(areaName)})`);
      assert.deepEqual((await savedArea()).members, [member, shellMember]);
      await app.run(`${areaNode}.querySelector('.canvas-area-more').click()`);
      await click('.canvas-action-menu button', 'Alterar cor');
      await click('dialog[open] button', 'Rosa');
      assert.equal((await savedArea()).color, 'rose');
      assert(await app.run(`getComputedStyle(${areaButton}.querySelector('.canvas-area-dot')).backgroundColor ===
        getComputedStyle(${areaNode}.querySelector('.canvas-area-dot')).backgroundColor`));
      await click('.agent-canvas-folders button', 'Terminais independentes');
      await app.run(`${areaButton}.click()`);
      await waitFor(() => app.run(`${areaNode}?.hasAttribute('data-highlight') && Boolean(${card(customTitle)})
        && document.querySelector('.canvas-nav[aria-current="true"]').textContent.trim() === 'Todas as instâncias'`));
      await waitFor(() => app.run('!document.querySelector(".agent-canvas-world[data-smooth]")'));
      const beforeMove = await savedArea();
      const [x, y] = await app.run(`(() => {
        const rect = ${areaNode}.querySelector('.canvas-area-header').getBoundingClientRect();
        return [rect.left + 10, rect.top + rect.height / 2];
      })()`);
      await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', buttons: 1, x, y, clickCount: 1 });
      await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', button: 'left', buttons: 1, x: x + 30, y: y + 24 });
      await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', buttons: 0, x: x + 30, y: y + 24, clickCount: 1 });
      await waitFor(async () => (await savedArea()).rect.x > beforeMove.rect.x);
      await app.run('document.querySelector(".agent-canvas-viewport").focus()');
      await shortcut('z', 2);
      assert.deepEqual(await savedArea(), beforeMove);
      await app.run(`${areaNode}.querySelector('[data-edge="e"]').focus()`);
      await key('ArrowRight', 'ArrowRight', 39);
      assert.equal((await savedArea()).rect.width, beforeMove.rect.width + 24);
      await shortcut('z', 2);
      const areaTerminal = 'Novo terminal na área ' + driver;
      await app.run(`${areaNode}.querySelector('.canvas-area-more').click()`);
      await launch('Terminal', driver, areaTerminal, { area: areaName, prompt: areaTerminal });
      const addedId = await sessionId(areaTerminal);
      const addedMember = await app.run(`${card(areaTerminal)}.dataset.logicalId`);
      assert.deepEqual((await savedArea()).members, [member, shellMember, addedMember]);
      await zoomTo('full', 'Aumentar zoom');
      const listToggle = `${areaButton}.parentElement.querySelector('.canvas-toggle')`;
      if (!await app.run(`${listToggle}.getAttribute('aria-expanded') === 'true'`)) await app.run(`${listToggle}.click()`);
      const areaMember = title => `[...${areaButton}.closest('[data-color]').querySelectorAll('.canvas-area-member')]
        .find(button => button.textContent.trim() === ${JSON.stringify(title)})`;
      const focusMember = async title => {
        await app.run(`${areaMember(title)}.click()`);
        await waitFor(() => app.run('!document.querySelector(".agent-canvas-world[data-smooth]")'));
      };
      await focusMember(areaTerminal);
      const readLayout = () => app.run(allLayout);
      const beforeResize = await readLayout();
      const sourceRect = (await savedArea()).rect;
      const centerOf = expression => app.run(`(() => {
        const rect = ${expression}.getBoundingClientRect();
        return [(rect.left + rect.right) / 2, (rect.top + rect.bottom) / 2];
      })()`);
      const [resizeX, resizeY] = await centerOf(`${card(areaTerminal)}.querySelector('[data-card-edge="s"]')`);
      await drag(resizeX, resizeY, 0, 28, async () => {
        await waitFor(() => app.run(`parseFloat(${areaNode}.style.height) > ${sourceRect.height}`));
        assert.deepEqual(await readLayout(), beforeResize);
      });
      assert((await savedArea()).rect.height > sourceRect.height);
      await app.run('document.querySelector(".agent-canvas-viewport").focus()');
      await shortcut('z', 2);
      assert.deepEqual(await readLayout(), beforeResize);
      const [dragX, dragY] = await centerOf(`${card(areaTerminal)}.querySelector('.agent-canvas-card-select')`);
      const terminalBounds = await app.run(`${card(areaTerminal)}.getBoundingClientRect().width`);
      const sourceX = sourceRect.x;
      await drag(dragX, dragY, -Math.round(terminalBounds * .65), 0, async () => {
        await waitFor(() => app.run(`parseFloat(${areaNode}.style.left) < ${sourceX}`));
        assert.deepEqual(await readLayout(), beforeResize);
      });
      assert((await savedArea()).rect.x < sourceX && (await savedArea()).members.includes(addedMember));
      await app.run('document.querySelector(".agent-canvas-viewport").focus()');
      await shortcut('z', 2);
      assert.deepEqual(await readLayout(), beforeResize);
      await app.run(`${card(areaTerminal)}.querySelector('.session-delete').click()`);
      await click('dialog[open] button', 'Excluir permanentemente');
      await removed(areaTerminal, addedId);
      assert.deepEqual((await savedArea()).members, [member, shellMember]);
      await action(shell, 'Ocultar nó');
      await waitFor(async () => !(await sessionId(shell)));
      assert.deepEqual((await savedArea()).members, [member, shellMember]);
      await app.run('document.querySelector(".agent-canvas-sidebar .canvas-hidden").click()');
      await click('dialog[open] button', 'Restaurar todas');
      await waitFor(async () => Boolean(await sessionId(shell)));
      await app.run('document.querySelector(".canvas-areas-heading button").click()');
      await waitFor(() => app.run('document.activeElement.getAttribute("aria-label") === "Nome da área"'));
      const targetArea = await app.run('document.querySelector(".canvas-area[data-active]").dataset.areaId');
      await key('Escape', 'Escape', 27);
      await app.run(`(() => {
        const transfer = new DataTransfer();
        document.querySelector('[data-sidebar-session-id="' + ${JSON.stringify(parentId)} + '"]').dispatchEvent(
          new DragEvent('dragstart', { bubbles: true, dataTransfer: transfer }));
        document.querySelector('[data-area-drop="' + ${JSON.stringify(targetArea)} + '"]').dispatchEvent(
          new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }));
      })()`);
      assert.deepEqual((await savedArea()).members, [shellMember]);
      assert.deepEqual(await app.run(`${allLayout}.areas.find(area => area.id === ${JSON.stringify(targetArea)}).members`), [member]);
      await app.run('document.querySelector(".agent-canvas-viewport").focus()');
      await shortcut('z', 2);
      assert.deepEqual((await savedArea()).members, [member, shellMember]);
      await app.run(`document.querySelector('.canvas-area[data-area-id="' + ${JSON.stringify(targetArea)}
        + '"] .canvas-area-more').click()`);
      await click('.canvas-action-menu button', 'Desagrupar');
      await app.run(`(() => {
        const search = document.querySelector('.canvas-search input');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(search, ${JSON.stringify(shell)});
        search.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      assert(await app.run(`${areaButton}.closest('[data-color]').querySelector('.canvas-area-member').textContent.trim() === ${JSON.stringify(shell)}`));
      await app.run(`document.querySelector('.canvas-search input').focus()`);
      await key('Escape', 'Escape', 27);
      await app.run(`${areaButton}.click()`);
      await app.run(`${areaButton}.focus()`);
      await shortcut('G', 10);
      await waitFor(() => app.run(`!${areaButton}`));
      await shortcut('z', 2);
      await waitFor(() => app.run(`Boolean(${areaButton})`));
      assert.deepEqual((await savedArea()).members, [member, shellMember]);
      const linked = [];
      for (const title of ['Primeiro subagente da área ' + driver, 'Segundo subagente da área ' + driver]) {
        await app.run(`${areaNode}.querySelector('.canvas-area-more').click()`);
        await launch('Subagente', driver, title, { area: areaName, parentId });
        linked.push({ title, id: await app.run(`${card(title)}.dataset.logicalId`) });
      }
      const [first, second] = linked.map(entry => entry.id);
      assert.deepEqual((await savedArea()).members, [member, shellMember, first, second]);
      const arranged = await readLayout();
      assert.equal(arranged.nodes[first].x, arranged.nodes[member].x + arranged.nodes[member].width + 48);
      assert.equal(arranged.nodes[second].x, arranged.nodes[first].x);
      assert(arranged.nodes[second].y >= arranged.nodes[first].y + arranged.nodes[first].height + 24);
      await app.run(`${areaButton}.click()`);
      await waitFor(() => app.run('!document.querySelector(".agent-canvas-world[data-smooth]")'));
      const grouped = await readLayout();
      const [groupX, groupY] = await app.run(`(() => {
        const header = ${areaNode}.querySelector('.canvas-area-header');
        const rect = header.getBoundingClientRect();
        const y = Math.round(rect.top + rect.height / 2);
        for (let x = Math.ceil(rect.left + 8); x < rect.right; x += 4) {
          const hit = document.elementFromPoint(x, y);
          if (header.contains(hit) && !hit.closest('input, .canvas-area-more')) return [x, y];
        }
        throw new Error('Cabeçalho da área inacessível para arraste');
      })()`);
      const groupLeft = (await savedArea()).rect.x;
      await drag(groupX, groupY, 34, 26, async () => {
        await waitFor(() => app.run(`parseFloat(${areaNode}.style.left) > ${groupLeft}`));
        assert.deepEqual(await readLayout(), grouped);
      });
      await waitFor(async () => (await savedArea()).rect.x > groupLeft);
      const movedGroup = await readLayout();
      for (const id of (await savedArea()).members) {
        assert(Math.abs((movedGroup.nodes[id].x - grouped.nodes[id].x) * grouped.camera.zoom - 34) < 1);
        assert(Math.abs((movedGroup.nodes[id].y - grouped.nodes[id].y) * grouped.camera.zoom - 26) < 1);
      }
      await app.run('document.querySelector(".agent-canvas-viewport").focus()');
      await shortcut('z', 2);
      await waitFor(async () => (await savedArea()).rect.x === groupLeft);
      assert.deepEqual(await readLayout(), grouped);
      await zoomTo('mini', 'Diminuir zoom');
      const control = await readLayout();
      const links = () => app.run('document.querySelectorAll(".canvas-edges g").length');
      const connectionCount = await links();
      assert(connectionCount >= 2);
      for (const title of [customTitle, shell, ...linked.map(entry => entry.title)]) {
        assert(await app.run(`!${card(title)}.hidden && ${card(title)}.getBoundingClientRect().width > 0
          && ${card(title)}.querySelector('.agent-status').getBoundingClientRect().height > 0`));
      }
      await waitFor(() => app.run(`Boolean(${card(customTitle)}.querySelector('.canvas-mini-tokens'))
        && Boolean(${areaNode}.querySelector('.canvas-area-tokens'))`));
      assert(await app.run(`${card(customTitle)}.querySelector('.canvas-mini-tokens').textContent.includes('tok')`));
      assert(await app.run(`${areaNode}.querySelector('.canvas-area-tokens').textContent.includes('∑')`));
      await app.run(`${card(customTitle)}.querySelector('.canvas-mini-tokens').click()`);
      await waitFor(() => app.run('Boolean(document.querySelector("dialog[open].token-usage-modal"))'));
      await key('Escape', 'Escape', 27);
      await waitFor(() => app.run('!document.querySelector("dialog[open].token-usage-modal")'));
      if (!await app.run(`${listToggle}.getAttribute('aria-expanded') === 'true'`)) await app.run(`${listToggle}.click()`);
      await focusMember(linked[0].title);
      assert.equal((await readLayout()).camera.zoom, control.camera.zoom);
      assert.deepEqual((await readLayout()).nodes, control.nodes);
      assert.equal(await links(), connectionCount);
      assert(await app.run(`!${card(linked[0].title)}.hasAttribute('data-maximized')`));
      await zoomTo('full', 'Aumentar zoom');
      assert.equal(await links(), connectionCount);
      await waitFor(() => app.run(`!${card(linked[0].title)}.hasAttribute('data-compact')`));
      assert.equal(await sessionId(customTitle), parentId);
      launched.push({ driver, title: customTitle, parentId, member, areaName, linked, firstRect: grouped.nodes[first] });
      console.log(`${driver}: lançamento, recuperação da confirmação, PTY, pastas, chat, repasse e áreas`);
    }

    await app.run('document.querySelector(".canvas-areas-heading button").click()');
    await waitFor(() => app.run('document.activeElement.getAttribute("aria-label") === "Nome da área"'));
    await app.send('Input.insertText', { text: 'Nome cancelado' });
    await key('Escape', 'Escape', 27);
    const emptyAreaId = await app.run('document.querySelector(".canvas-area[data-active]").dataset.areaId');
    assert.equal(await app.run(`document.querySelector('.canvas-area[data-area-id="${emptyAreaId}"] .canvas-area-name').textContent`), 'Área 1');
    await app.run(`(() => {
      const board = document.querySelector('.agent-canvas-viewport');
      const rect = board.getBoundingClientRect();
      board.dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true, cancelable: true, button: 2, clientX: rect.left + 10, clientY: rect.top + 10,
      }));
    })()`);
    await click('.canvas-action-menu button', 'Criar área');
    await waitFor(() => app.run('document.activeElement.getAttribute("aria-label") === "Nome da área"'));
    await key('Escape', 'Escape', 27);
    assert.equal(await app.run('document.querySelectorAll(".canvas-area").length'), launched.length + 2);
    await app.run('document.querySelector(".canvas-area[data-active] .canvas-area-more").click()');
    await click('.canvas-action-menu button', 'Desagrupar');

    // Minimapa: aberto por padrão, hover, clique preservando zoom, arraste, modo foco e toggle (dock + M)
    assert(await app.run(`Boolean(document.querySelector('.canvas-minimap'))
      && document.querySelector('.canvas-dock [aria-label="Minimapa"]').getAttribute('aria-pressed') === 'true'
      && document.querySelectorAll('[data-minimap-area]').length === ${launched.length + 1}
      && document.querySelectorAll('[data-minimap-card]').length >= ${launched.length * 3}
      && Boolean(document.querySelector('[data-minimap-viewport]'))`));
    await tool('Diminuir zoom');
    const minimapTarget = launched[0];
    const [cardMapX, cardMapY] = await app.run(`(() => {
      const rect = document.querySelector('[data-minimap-card="${minimapTarget.member}"]').getBoundingClientRect();
      return [rect.left + rect.width / 2, rect.top + rect.height / 2];
    })()`);
    await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: cardMapX, y: cardMapY });
    await waitFor(() => app.run(`document.querySelector('.canvas-minimap-label')?.textContent.includes(${JSON.stringify(minimapTarget.title)})`));
    const beforeMinimapClick = await app.run(`JSON.parse(localStorage.getItem(${JSON.stringify('arsenal-canvas-v1:' + JSON.stringify([project, 'geral', 'all']))}))`);
    await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', buttons: 1, x: cardMapX, y: cardMapY, clickCount: 1 });
    await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', buttons: 0, x: cardMapX, y: cardMapY, clickCount: 1 });
    await waitFor(() => app.run('!document.querySelector(".agent-canvas-world[data-smooth]")'));
    const afterMinimapClick = await app.run(`JSON.parse(localStorage.getItem(${JSON.stringify('arsenal-canvas-v1:' + JSON.stringify([project, 'geral', 'all']))}))`);
    assert.equal(afterMinimapClick.camera.zoom, beforeMinimapClick.camera.zoom);
    assert(await app.run(`${card(minimapTarget.title)}.hasAttribute('data-selected')`));
    const [vpMapX, vpMapY] = await app.run(`(() => {
      const rect = document.querySelector('[data-minimap-viewport]').getBoundingClientRect();
      return [rect.left + rect.width / 2, rect.top + rect.height / 2];
    })()`);
    await drag(vpMapX, vpMapY, 18, 12);
    const afterMinimapDrag = await waitFor(async () => {
      const next = await app.run(`JSON.parse(localStorage.getItem(${JSON.stringify('arsenal-canvas-v1:' + JSON.stringify([project, 'geral', 'all']))}))`);
      return next.camera.x !== afterMinimapClick.camera.x || next.camera.y !== afterMinimapClick.camera.y ? next : false;
    });
    assert.equal(afterMinimapDrag.camera.zoom, afterMinimapClick.camera.zoom);
    assert.deepEqual(afterMinimapDrag.nodes, afterMinimapClick.nodes);
    assert.equal(await app.run('Boolean(document.querySelector(".canvas-area-marquee"))'), false);
    await tool('Minimapa');
    assert(await app.run(`!document.querySelector('.canvas-minimap')
      && document.querySelector('.canvas-dock [aria-label="Minimapa"]').getAttribute('aria-pressed') === 'false'`));
    await app.run('document.querySelector(".agent-canvas-viewport").focus()');
    await key('m', 'KeyM', 77);
    assert(await app.run(`Boolean(document.querySelector('.canvas-minimap'))
      && document.querySelector('.canvas-dock [aria-label="Minimapa"]').getAttribute('aria-pressed') === 'true'`));

    const narrowTitle = 'Mapa de agentes antigravity';
    await app.send('Emulation.setDeviceMetricsOverride', { width: 540, height: 720, deviceScaleFactor: 1, mobile: false });
    assert(await app.run(`(() => {
      const map = document.querySelector('.canvas-minimap')?.getBoundingClientRect();
      const board = document.querySelector('.agent-canvas-viewport').getBoundingClientRect();
      const dock = document.querySelector('.canvas-dock').getBoundingClientRect();
      return Boolean(map) && map.left >= board.left && map.right <= board.right && map.bottom <= dock.top + 6;
    })()`));
    assert(await app.run(`(() => {
      const pane = document.querySelector('.agent-canvas-sidebar');
      const list = pane.querySelector('.canvas-scroll');
      const footer = pane.querySelector('.canvas-hidden').getBoundingClientRect();
      list.scrollTop = list.scrollHeight;
      return list.scrollWidth <= list.clientWidth && pane.scrollWidth <= pane.clientWidth
        && footer.bottom <= pane.getBoundingClientRect().bottom && list.getBoundingClientRect().bottom <= footer.top;
    })()`));
    await app.run(`document.querySelector('[aria-label="Enquadrar todos"]').click()`);
    const narrowOverview = await geometry(narrowTitle);
    await focusCard(narrowTitle);
    await waitFor(() => app.run('document.activeElement.matches(".canvas-expand")'));
    assert.equal(await app.run('Boolean(document.querySelector(".canvas-minimap"))'), false);
    await key('Escape', 'Escape', 27);
    await waitFor(() => app.run('!document.querySelector("[data-maximized]")'));
    assert.equal(await app.run('Boolean(document.querySelector(".canvas-minimap"))'), true);
    assert.deepEqual(await geometry(narrowTitle), narrowOverview);
    for (let i = 0; i < 10 && await app.run('document.querySelector(".agent-canvas-world").dataset.detail !== "full"'); i++) await tool('Aumentar zoom');
    assert.equal(await app.run('document.querySelector(".agent-canvas-world").dataset.detail'), 'full');
    const beforeInlineChat = await geometry(narrowTitle);
    const viewportWidth = await app.run('document.querySelector(".agent-canvas-viewport").clientWidth');
    await action(narrowTitle, 'Fechar conversa');
    await action(narrowTitle, 'Conversa');
    const narrowChat = `${card(narrowTitle)}.querySelector('.agent-canvas-chat')`;
    await waitFor(() => app.run(`Boolean(${narrowChat}?.querySelector('.orchestrator-composer'))`));
    assert(await app.run(`(() => {
      const node = ${card(narrowTitle)};
      const panel = node.querySelector('.agent-canvas-chat');
      const bounds = node.getBoundingClientRect();
      const chatBounds = panel.getBoundingClientRect();
      return chatBounds.width <= bounds.width && chatBounds.height < bounds.height
        && bounds.right >= chatBounds.right && !document.querySelector('.agent-canvas-conversation')
        && document.querySelector('.agent-canvas-viewport').clientWidth === ${viewportWidth};
    })()`));
    await app.run(`${narrowChat}.focus()`);
    await key('Escape', 'Escape', 27);
    await waitFor(() => app.run(`!${narrowChat}`));
    assert.deepEqual(await geometry(narrowTitle), beforeInlineChat);
    assert(await app.run(`${card(narrowTitle)}.contains(document.activeElement)`));

    const hiddenTerminal = 'Shell Canvas antigravity';
    const hiddenId = await sessionId(hiddenTerminal);
    await app.run(`document.querySelector('[data-sidebar-session-id="${hiddenId}"]').parentElement.querySelector('.canvas-more').click()`);
    await click('.agent-canvas-sidebar-menu button', 'Ocultar nó');
    await waitFor(async () => !(await sessionId(hiddenTerminal)));
    assert(await app.run(`!document.querySelector('[data-sidebar-session-id="${hiddenId}"]')`));
    await app.run(`document.querySelector('[aria-label="Aumentar zoom"]').click()`);
    await app.run('document.querySelector(".agent-canvas-viewport").focus()');
    await key('ArrowLeft', 'ArrowLeft', 37);
    const savedGeometry = await geometry(narrowTitle);
    const savedSession = await sessionId(narrowTitle);
    const layoutKey = 'arsenal-canvas-v1:' + JSON.stringify([project, 'geral', 'all']);
    await app.run(`(() => {
      const key = ${JSON.stringify(layoutKey)};
      const layout = JSON.parse(localStorage.getItem(key));
      for (const { member, linked } of ${JSON.stringify(launched)}) {
        const parent = layout.nodes[member];
        const child = layout.nodes[linked[1].id];
        Object.assign(child, { x: parent.x, y: parent.y });
      }
      localStorage.setItem(key, JSON.stringify(layout));
    })()`);
    await app.run('document.querySelector(".canvas-minimap-close").click()');
    assert.equal(await app.run('Boolean(document.querySelector(".canvas-minimap"))'), false);
    await app.run(`${mainToggle}.click()`);
    assert(await app.run(`${mainSidebar}.hidden`));
    const exited = once(child, 'exit', { signal: AbortSignal.timeout(20000) });
    await main.run('setTimeout(() => process.mainModule.require("electron").app.quit(), 10); true');
    app.close();
    main.close();
    await exited;
    await boot();
    await waitFor(() => app.run('document.querySelector(".projects summary")?.textContent.includes("Projeto Canvas")'));
    assert(await app.run(`${mainSidebar}.hidden && ${mainToggle}.getAttribute('aria-expanded') === 'false'`));
    await app.run(`${mainToggle}.click()`);
    await click('.sidebar nav button', 'Canvas');
    await waitFor(async () => await sessionId(narrowTitle) === savedSession);
    assert(await app.run(`!document.querySelector('.canvas-minimap')
      && document.querySelector('.canvas-dock [aria-label="Minimapa"]').getAttribute('aria-pressed') === 'false'`));
    await tool('Minimapa');
    assert(await app.run('Boolean(document.querySelector(".canvas-minimap"))'));
    assert(await app.run(`Boolean(document.querySelector('.canvas-area[data-area-id="${emptyAreaId}"]'))`));
    assert.deepEqual(await geometry(narrowTitle), savedGeometry);
    assert.equal(await sessionId(hiddenTerminal), undefined);
    assert.equal(await app.run('Boolean(document.querySelector(".agent-canvas-terminal"))'), false);
    const recovered = await app.run(`JSON.parse(localStorage.getItem(${JSON.stringify(layoutKey)}))`);
    for (const { areaName, member, linked, firstRect } of launched) {
      const [first, second] = linked.map(entry => entry.id);
      assert.deepEqual(recovered.nodes[first], firstRect);
      assert.equal(recovered.nodes[second].x, recovered.nodes[member].x + recovered.nodes[member].width + 48);
      assert(recovered.nodes[second].y >= recovered.nodes[first].y + recovered.nodes[first].height + 24);
      assert(recovered.areas.find(area => area.name === areaName).members.includes(second));
    }
    for (const { driver, title, parentId } of launched) {
      await action(title, 'Conversa');
      await waitFor(() => history(`Resposta urgente (pronto canvas-${driver}) por`));
      assert.equal(await app.run('Boolean(document.querySelector(".agent-canvas-chat .orchestrator-composer"))'), false);
      await app.run(`document.querySelector('.agent-canvas-chat [aria-label="Saída do CLI"]').click()`);
      await waitFor(() => app.run(`Boolean(${card(title)}.querySelector('.agent-canvas-chat .archived-output'))`));
      await click('.agent-canvas-chat .terminal-actions button', 'Reabrir com memória');
      await waitFor(() => app.run('Boolean(document.querySelector(".agent-canvas-chat .orchestrator-composer"))'));
      assert.equal(await sessionId(title), parentId);
      await action(title, 'Fechar conversa');
    }
    assert.equal(await sessionId(narrowTitle), savedSession);
    assert.deepEqual(await geometry(narrowTitle), savedGeometry);
    assert.equal(await sessionId(hiddenTerminal), undefined);
    assert(hiddenId);

    await app.send('Emulation.setDeviceMetricsOverride', { width: 540, height: 720, deviceScaleFactor: 1, mobile: false });
    for (const { driver, title, parentId, linked } of launched) {
      await click('.agent-canvas-folders button', title);
      // A folder survives deletion of its parent while it still has children.
      for (const child of linked) {
        const childId = await sessionId(child.title);
        assert(childId);
        await app.run(`${card(child.title)}.querySelector('.session-delete').click()`);
        await click('dialog[open].session-delete-dialog button', 'Excluir permanentemente');
        await removed(child.title, childId);
      }
      const row = `document.querySelector('[data-sidebar-session-id="${parentId}"]')`;
      assert(await app.run(`${row}.closest('.canvas-section').querySelector('summary').textContent === 'Fixadas'`));
      await app.run(`${row}.parentElement.querySelector('.canvas-more').click()`);
      await click('.agent-canvas-sidebar-menu button', 'Desafixar sessão');
      await waitFor(() => app.run(`${row}.closest('.canvas-section').querySelector('summary').textContent !== 'Fixadas'`));
      await app.run(`${row}.focus()`);
      await key('ContextMenu', 'ContextMenu', 93);
      await waitFor(() => app.run(`(() => {
        const menu = document.querySelector('.agent-canvas-sidebar-menu');
        const bounds = menu?.getBoundingClientRect();
        return menu?.contains(document.activeElement) && bounds.right <= innerWidth && bounds.bottom <= innerHeight;
      })()`));
      await key('ArrowDown', 'ArrowDown', 40);
      assert.equal(await app.run('document.activeElement.textContent.trim()'), 'Excluir sessão');
      await key('Enter', 'Enter', 13);
      await waitFor(() => app.run('document.querySelector("dialog[open].session-delete-dialog")?.textContent.includes("A execução em andamento será encerrada.")'));
      await click('dialog[open].session-delete-dialog button', 'Excluir permanentemente');
      await removed(title, parentId);
      await waitFor(() => app.run(`!${row} && document.querySelector('.agent-canvas-folders [aria-current="true"]')?.textContent === 'Todas as instâncias'`));
      console.log(`${driver}: exclusão pelo card e pelo menu lateral confirmada`);
    }

  } finally {
    app?.close();
    main?.close();
    if (child && child.exitCode === null) child.kill();
    await fs.rm(temporary, { recursive: true, force: true, maxRetries: 5 });
  }
})().then(() => process.exit(0)).catch(error => { console.error(error); process.exit(1); });
