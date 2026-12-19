const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { windows, root, waitFor, client } = require('./helpers.cjs');

(async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-subagent-mgmt-ui-'));
  const profile = path.join(temporary, 'profile');
  const project = path.join(temporary, 'ProjetoSubagentes');
  const fixtureBin = path.join(temporary, 'bin');
  await Promise.all([profile, project, fixtureBin].map(folder => fs.mkdir(folder, { recursive: true })));
  await fs.mkdir(path.join(project, 'src', 'api'), { recursive: true });
  await fs.writeFile(path.join(project, 'AGENTS.md'), '# Regras\n');
  await fs.writeFile(path.join(project, 'src', 'api', 'schema.ts'), 'export const ok = true;\n');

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
  const agyShim = path.join(fixtureBin, 'agy-subagent.cjs');
  await fs.copyFile(agyFixture, agyShim);
  if (!windows) {
    await fs.writeFile(path.join(fixtureBin, 'agy'), `#!/bin/sh\nexec "${process.execPath}" "${agyShim}" "$@"\n`, { mode: 0o755 });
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
      if (${windows}) {
        const { AntigravityDriver } = process.mainModule.require('./providers/registry.cjs');
        AntigravityDriver.prototype.detectBinaryPath = async () => ${JSON.stringify(agyShim + '.cmd')};
        AntigravityDriver.prototype.getNpmShimInvocation = async (_, args) => ({
          command: ${JSON.stringify(process.execPath)}, commandArgs: [${JSON.stringify(agyShim)}, ...args],
        });
      }
      return true;
    })()`);

    await waitFor(() => app.run('Boolean(document.querySelector(".projects"))'));
    await app.run('document.querySelector(".projects summary").click()');
    await app.run('document.querySelector(".projects-menu > button").click()');
    await waitFor(() => app.run('document.querySelector(".projects summary")?.textContent.includes("ProjetoSubagentes")'));

    const launch = options => app.run(`window.arsenal.launch(${JSON.stringify({ project, contextId: 'geral', ...options })})`);

    for (const provider of ['claude', 'codex', 'antigravity']) {
      // 1. Abre orquestrador integrado para o provedor
      const parentTask = 'Verificar padrões da nova sessão Base ' + provider;
      const parent = await launch({ driver: provider, mode: 'interactive', integrated: true, prompt: parentTask });
      await waitFor(() => app.run(`(() => {
        const btn = [...document.querySelectorAll('.agent-open')].find(el => el.textContent.includes(${JSON.stringify('Base ' + provider)}));
        if (!btn) return false;
        btn.click();
        return true;
      })()`));
      await waitFor(() => app.run('!document.querySelector(".orchestrator-stop") && document.querySelectorAll(".conversation-message.assistant").length >= 1'));

      // 2. Paridade de permissão em background-subagent: aprovação exibida e decidida na UI
      const approvalCmd = 'echo perm-' + provider;
      const permChild = await launch({
        driver: provider,
        mode: 'background-subagent',
        parentId: parent.id,
        prompt: 'approval-test ' + JSON.stringify({ command: approvalCmd }),
      });

      // Abre conversa do subagente pela AgentTree
      await waitFor(() => app.run(`(() => {
        const btn = [...document.querySelectorAll('.agent-open')].find(el => el.textContent.includes(${JSON.stringify(approvalCmd)}));
        if (!btn) return false;
        btn.click();
        return true;
      })()`));
      try {
        await waitFor(() => app.run(`document.querySelector('.conversation-approval')?.textContent.includes(${JSON.stringify(approvalCmd)})`));
      } catch (err) {
        const diag = await app.run(`window.arsenal.readConversation(${JSON.stringify(project)}, 'geral', ${JSON.stringify(permChild.id)})`).catch(e => String(e));
        const dom = await app.run(`document.querySelector('.orchestrator-pane')?.textContent?.slice(0, 500) ?? 'NO_PANE'`).catch(e => String(e));
        throw new Error(`${err.message}\nPROVIDER=${provider}\nCONV=${JSON.stringify(diag)}\nDOM=${dom}`);
      }
      assert.equal(
        await app.run(`Boolean(document.querySelector('.terminal-status-footer .autonomous-chat-toggle input'))`),
        true,
        `Subagente background em ${provider} deve exibir toggle de modo autônomo`,
      );
      await app.run(`[...document.querySelectorAll('.conversation-approval button')].find(b => b.textContent === 'Permitir uma vez').click()`);
      await waitFor(() => app.run(`([...document.querySelectorAll('.conversation-message.assistant')].some(el => el.textContent.includes('Permission granted')))`));

      // Volta para o orquestrador pai
      await waitFor(() => app.run(`(() => {
        const btn = [...document.querySelectorAll('.agent-open')].find(el => el.textContent.includes(${JSON.stringify('Base ' + provider)}));
        if (!btn) return false;
        btn.click();
        return true;
      })()`));

      // 3. Visibilidade de fila, motivo de conflito e cancelamento pela UI sem travar o lançamento
      const releaseFile = path.join(fixtureBin, 'release-scope-' + provider);
      await fs.rm(releaseFile, { force: true });
      const held = await launch({
        driver: provider,
        mode: 'background-subagent',
        parentId: parent.id,
        prompt: 'scope-hold ' + provider,
        subagentScope: { write: ['src/api'] },
      });

      const queuedTask = 'Leitura em fila ' + provider;
      const queuedResult = await launch({
        driver: provider,
        mode: 'background-subagent',
        parentId: parent.id,
        prompt: queuedTask,
        subagentScope: { read: ['src/api/schema.ts'] },
        allowQueued: true,
      });
      assert.equal(queuedResult.queued, true, `Lançamento conflitante em ${provider} deve retornar imediatamente na fila`);

      // Confirma exibição na AgentTree e no painel do orquestrador com motivo "Conflito de escopo"
      await waitFor(() => app.run(`(() => {
        const treeItem = document.querySelector('.agent-queued-item');
        const panelItem = document.querySelector('.conversation-subagent-queue');
        return Boolean(
          treeItem?.textContent.includes(${JSON.stringify(queuedTask)})
          && treeItem?.textContent.includes('Conflito de escopo')
          && panelItem?.textContent.includes(${JSON.stringify(queuedTask)})
        );
      })()`));

      // Cancela subagente diretamente da fila pela UI
      await app.run(`document.querySelector('.conversation-subagent-queue button').click()`);
      await waitFor(() => app.run('!document.querySelector(".agent-queued-item") && !document.querySelector(".conversation-subagent-queue")'));
      const queueAfterCancel = await app.run('window.arsenal.subagentQueue()');
      assert.equal(queueAfterCancel.pendingCount, 0);

      // Libera o subagente que segurava o escopo e confirma drenagem completa das vagas
      await fs.writeFile(releaseFile, '');
      await waitFor(async () => {
        const state = await app.run('window.arsenal.subagentQueue()');
        return state.activeCount === 0 && state.pendingCount === 0;
      });
      assert.ok(held.id && permChild.id);
    }

    console.log('subagent-management-ui passed (claude, codex, antigravity)');
  } finally {
    try { await app?.close(); } catch {}
    try { await main?.close(); } catch {}
    if (processHandle && processHandle.exitCode === null) {
      if (windows) spawn('taskkill', ['/pid', String(processHandle.pid), '/t', '/f'], { windowsHide: true });
      else processHandle.kill('SIGKILL');
    }
    await fs.rm(temporary, { recursive: true, force: true }).catch(() => {});
  }
})().catch(error => {
  console.error(error);
  process.exit(1);
});
