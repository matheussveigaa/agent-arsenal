const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { windows, root, waitFor, client } = require('./helpers.cjs');

(async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-shell-e2e-'));
  const profile = path.join(temporary, 'profile');
  const project = path.join(temporary, 'Projeto Shell');
  await Promise.all([profile, project].map(folder => fs.mkdir(folder, { recursive: true })));

  let child;
  let app;
  let main;
  try {
    const executable = path.join(root, 'release', windows ? 'win-unpacked/Agent Arsenal.exe' : 'linux-unpacked/agent-arsenal');
    const args = ['--no-sandbox', '--disable-gpu', '--inspect=0', '--remote-debugging-port=0', '--user-data-dir=' + profile];
    const logPath = path.join(temporary, 'app.log');
    await fs.rm(path.join(profile, 'DevToolsActivePort'), { force: true });
    const log = await fs.open(logPath, 'w');
    child = spawn(windows ? executable : 'xvfb-run', windows ? args : ['-a', executable, ...args],
      { cwd: root, env: process.env, windowsHide: true, stdio: ['ignore', log.fd, log.fd] });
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
        const portFile = await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8');
        const value = Number(portFile.split(/\r?\n/)[0]);
        if (!value) throw new Error('Porta DevTools inválida');
        return value;
      } catch (error) {
        const out = await fs.readFile(logPath, 'utf8').catch(() => '');
        throw new Error(error.message + '\n' + out);
      }
    });
    const target = await waitFor(async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json())
      .find(entry => entry.url?.includes('dist/index.html') && entry.webSocketDebuggerUrl));
    app = await waitFor(() => client(target.webSocketDebuggerUrl));

    await main.run(`(() => {
      const { dialog, BrowserWindow } = process.mainModule.require('electron');
      dialog.showOpenDialog = async () => ({ filePaths: [${JSON.stringify(project)}] });
      BrowserWindow.getAllWindows().forEach(window => window.webContents.setBackgroundThrottling(false));
    })()`);
    await app.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

    // Choose project via mocked native dialog
    await app.run(`window.arsenal.chooseProject()`);
    await waitFor(() => app.run(`Boolean(document.querySelector('.workspace-topbar-actions button[title*="Terminal"]'))`));

    // 1. Open shell in dock via topbar button and execute native command
    await app.run(`document.querySelector('.workspace-topbar-actions button[title*="Terminal"]')?.click()`);
    await waitFor(() => app.run(`document.querySelectorAll('.shell-panel .shell-tab').length === 1`));
    await waitFor(() => app.run(`Boolean(document.querySelector('.shell-panel .xterm-helper-textarea'))`));

    const marker = 'SHELL_E2E_OK_' + Date.now();
    await app.run(`window.arsenal.listShells().then(list => window.arsenal.writeShell(list[0].id, ${JSON.stringify(`echo ${marker}\r`)}))`);
    await waitFor(() => app.run(`document.querySelector('.shell-panel .xterm-rows')?.textContent?.includes(${JSON.stringify(marker)})`));

    // Verify multiple tabs keep only one visible terminal host at a time
    await app.run(`document.querySelector('.shell-panel .shell-new-btn')?.click()`);
    await waitFor(() => app.run(`document.querySelectorAll('.shell-panel .shell-tab').length === 2`));
    const visibleHosts = await app.run(`[...document.querySelectorAll('.shell-panel .shell-terminal-host')].filter(el => getComputedStyle(el).display !== 'none').length`);
    assert.equal(visibleHosts, 1);
    // Close second tab and return to first with marker intact
    await app.run(`document.querySelectorAll('.shell-panel .shell-tab-close')[1]?.click()`);
    await waitFor(() => app.run(`document.querySelectorAll('.shell-panel .shell-tab').length === 1`));
    await waitFor(() => app.run(`document.querySelector('.shell-panel .xterm-rows')?.textContent?.includes(${JSON.stringify(marker)})`));

    // 2. Switch dock modes: Sessões | Shell | Dividir
    await app.run(`Array.from(document.querySelectorAll('.terminal-mode-switcher button')).find(b => b.textContent === 'Dividir')?.click()`);
    await waitFor(() => app.run(`Boolean(document.querySelector('.terminal-split.is-split'))`));
    await app.run(`Array.from(document.querySelectorAll('.terminal-mode-switcher button')).find(b => b.textContent === 'Sessões')?.click()`);
    await waitFor(() => app.run(`!document.querySelector('.terminal-split.is-split')`));

    // 3. Switch to Canvas: dock starts hidden
    await app.run(`Array.from(document.querySelectorAll('.workspace-nav button')).find(b => b.textContent?.includes('Canvas'))?.click()`);
    await waitFor(() => app.run(`Boolean(document.querySelector('.agent-canvas'))`));
    assert.equal(await app.run(`Boolean(document.querySelector('.terminal-mount[hidden]'))`), true);

    // 4. Toggle shell dock in Canvas via Ctrl+` and toolbar button
    await app.run(`window.dispatchEvent(new KeyboardEvent('keydown', { ctrlKey: true, code: 'Backquote', key: '\`', bubbles: true, cancelable: true }))`);
    await waitFor(() => app.run(`!document.querySelector('.terminal-mount')?.hasAttribute('hidden')`));
    await app.run(`window.dispatchEvent(new KeyboardEvent('keydown', { ctrlKey: true, code: 'Backquote', key: '\`', bubbles: true, cancelable: true }))`);
    await waitFor(() => app.run(`Boolean(document.querySelector('.terminal-mount[hidden]'))`));
    await app.run(`document.querySelector('.agent-canvas-terminal-toggle')?.click()`);
    await waitFor(() => app.run(`!document.querySelector('.terminal-mount')?.hasAttribute('hidden')`));

    // 5. Pin shell to Canvas card, verify history preserved
    await app.run(`Array.from(document.querySelectorAll('.shell-panel button')).find(b => b.textContent?.includes('Fixar no Canvas'))?.click()`);
    await waitFor(() => app.run(`Boolean(document.querySelector('article.agent-canvas-card[data-kind="shell"]'))`));
    await waitFor(() => app.run(`document.querySelector('article.agent-canvas-card[data-kind="shell"] .xterm-rows')?.textContent?.includes(${JSON.stringify(marker)})`));

    // 6. Focus mode + Esc inside .xterm must NOT exit focus mode
    await app.run(`document.querySelector('article.agent-canvas-card[data-kind="shell"] .canvas-expand')?.click()`);
    await waitFor(() => app.run(`Boolean(document.querySelector('article.agent-canvas-card[data-kind="shell"][data-maximized]'))`));
    await app.run(`(() => {
      const textarea = document.querySelector('article.agent-canvas-card[data-kind="shell"] .xterm-helper-textarea');
      textarea?.focus();
      textarea?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    })()`);
    assert.equal(await app.run(`Boolean(document.querySelector('article.agent-canvas-card[data-kind="shell"][data-maximized]'))`), true);

    // Exit focus mode via button
    await app.run(`document.querySelector('article.agent-canvas-card[data-kind="shell"] .canvas-expand')?.click()`);
    await waitFor(() => app.run(`!document.querySelector('article.agent-canvas-card[data-kind="shell"][data-maximized]')`));

    // 7. Return shell to dock preserving history, then close
    await app.run(`Array.from(document.querySelectorAll('article.agent-canvas-card[data-kind="shell"] button')).find(b => b.textContent?.includes('Voltar ao dock'))?.click()`);
    await waitFor(() => app.run(`!document.querySelector('article.agent-canvas-card[data-kind="shell"]') && document.querySelector('.shell-panel .xterm-rows')?.textContent?.includes(${JSON.stringify(marker)})`));

    await app.run(`document.querySelector('.shell-panel .shell-tab-close')?.click()`);
    await waitFor(() => app.run(`!document.querySelector('.shell-panel .shell-tab')`));

    console.log('shell-terminal-ui.cjs passed');
  } finally {
    await app?.close();
    await main?.close();
    if (child && child.exitCode === null) {
      child.kill();
      await once(child, 'exit').catch(() => {});
    }
    await fs.rm(temporary, { recursive: true, force: true }).catch(() => {});
  }
})();
