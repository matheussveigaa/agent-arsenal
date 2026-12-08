const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { windows, root, waitFor, client } = require('./helpers.cjs');

(async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-cron-ui-'));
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
    await waitFor(() => app.run('document.querySelector(".projects summary")?.textContent.includes("Projeto")'));

    async function openChat(provider, taskText) {
      await app.run(`(() => {
        document.querySelector('.switch button').click();
        document.querySelector('.orchestrator-mode input:not(:checked)')?.click();
        Array.from(document.querySelectorAll('.harness'))
          .find(button => button.textContent.toLowerCase().includes(${JSON.stringify(provider)})).click();
        const task = document.querySelector('#session-task');
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')
          .set.call(task, ${JSON.stringify(taskText)});
        task.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await waitFor(() => app.run('!document.querySelector(".launch .primary")?.disabled'));
      await app.run('document.querySelector(".launch .primary").click()');
      await waitFor(() => app.run(`Boolean(document.querySelector(".cron-composer-open")) &&
        document.querySelector(".conversation-history")?.textContent.includes(${JSON.stringify('Launch defaults: ' + provider)}) &&
        !document.querySelector(".orchestrator-stop")`));
    }

    // Abre chat 1 (Claude)
    await openChat('claude', 'Verificar padrões da nova sessão cron claude');

    // Abre modal pelo botão Crons e cria uma cron vinculada ao chat 1
    await app.run('document.querySelector(".cron-composer-open").click()');
    await waitFor(() => app.run('Boolean(document.querySelector(".cron-modal[open]"))'));
    await app.run('document.querySelector(".cron-new-btn").click()');
    await waitFor(() => app.run('Boolean(document.querySelector(".cron-create-form"))'));
    await app.run(`(() => {
      const form = document.querySelector('.cron-create-form');
      const nameInput = form.querySelector('input[type="text"]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(nameInput, 'Monitorar API Chat 1');
      nameInput.dispatchEvent(new Event('input', { bubbles: true }));
      const areas = form.querySelectorAll('textarea');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(areas[0], 'Verificar saude do servico');
      areas[0].dispatchEvent(new Event('input', { bubbles: true }));
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(areas[1], 'Checar endpoint /health e logs');
      areas[1].dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await app.run('document.querySelector(".cron-create-form button[type=submit]").click()');
    await waitFor(() => app.run('document.querySelector(".cron-modal")?.textContent.includes("Monitorar API Chat 1")'));
    await waitFor(() => app.run('document.querySelector(".cron-composer-badge")?.textContent?.trim() === "1"'));

    // Dispara imediatamente ("Agora"), aguarda concluir e entregar repasse ao chat 1
    await app.run(`(() => {
      const btn = Array.from(document.querySelectorAll('.cron-card-actions button'))
        .find(b => b.textContent.includes('Agora'));
      btn.click();
    })()`);
    await waitFor(() => app.run('document.querySelector(".cron-modal")?.textContent.includes("Concluída")'), { attempts: 150 });
    await app.run('document.querySelector(".cron-close-btn").click()');
    await waitFor(() => app.run('!document.querySelector(".cron-modal[open]")'));
    await waitFor(() => app.run('document.querySelector(".conversation-history")?.textContent.includes("Monitorar API Chat 1")'), { attempts: 150 });

    // Abre chat 2 (Codex) e valida que o modal mostra SOMENTE crons do chat corrente
    await openChat('codex', 'Verificar padrões da nova sessão cron codex');
    await app.run(`(() => {
      const input = document.querySelector('.orchestrator-composer textarea');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, '/cron');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    })()`);
    await waitFor(() => app.run('Boolean(document.querySelector(".cron-modal[open]"))'));
    const chat2Text = await app.run('document.querySelector(".cron-modal")?.textContent ?? ""');
    assert(!chat2Text.includes('Monitorar API Chat 1'), 'Modal do chat 2 não pode exibir cron do chat 1');
    assert(chat2Text.includes('Nenhuma cron ativa'), 'Chat 2 deve iniciar sem crons');

    // Cria cron no chat 2, cancela e verifica aba Finalizadas
    await app.run('document.querySelector(".cron-new-btn").click()');
    await waitFor(() => app.run('Boolean(document.querySelector(".cron-create-form"))'));
    await app.run(`(() => {
      const form = document.querySelector('.cron-create-form');
      const nameInput = form.querySelector('input[type="text"]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(nameInput, 'Cron Chat 2');
      nameInput.dispatchEvent(new Event('input', { bubbles: true }));
      const areas = form.querySelectorAll('textarea');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(areas[0], 'Checar fila');
      areas[0].dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await app.run('document.querySelector(".cron-create-form button[type=submit]").click()');
    await waitFor(() => app.run('document.querySelector(".cron-modal")?.textContent.includes("Cron Chat 2")'));
    await app.run('document.querySelector(".cron-cancel-btn").click()');
    await waitFor(() => app.run('document.querySelector(".cron-modal")?.textContent.includes("Nenhuma cron ativa")'));
    await app.run(`(() => {
      const tab = Array.from(document.querySelectorAll('.cron-tab')).find(b => b.textContent.includes('Finalizadas'));
      tab.click();
    })()`);
    await waitFor(() => app.run('document.querySelector(".cron-modal")?.textContent.includes("Cron Chat 2") && document.querySelector(".cron-modal")?.textContent.includes("Cancelada")'));

    console.log('Modal de crons (escopo por chat, execução como subagente, repasse e finalizadas) verificado na interface.');
  } catch (err) {
    if (app) {
      const diag = await app.run(`JSON.stringify({
        hasCronBtn: Boolean(document.querySelector('.cron-composer-open')),
        hasStop: Boolean(document.querySelector('.orchestrator-stop')),
        alert: document.querySelector('[role=alert]')?.textContent,
        history: document.querySelector('.conversation-history')?.textContent?.slice(0, 300),
      })`).catch(() => 'no-diag');
      console.error('DIAG:', diag);
    }
    throw err;
  } finally {
    app?.close();
    main?.close();
    if (processHandle && processHandle.exitCode === null) processHandle.kill();
    await fs.rm(temporary, { recursive: true, force: true, maxRetries: 5 });
  }
})().then(() => process.exit(0)).catch(error => { console.error(error); process.exit(1); });
