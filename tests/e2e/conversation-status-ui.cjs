const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { windows, root, waitFor, client } = require('./helpers.cjs');

(async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-chat-status-ui-'));
  const profile = path.join(temporary, 'profile');
  const project = path.join(temporary, 'Projeto');
  const fixtureBin = path.join(temporary, 'bin');
  await Promise.all([profile, project, fixtureBin].map(folder => fs.mkdir(folder, { recursive: true })));

  const git = (...args) => execFileSync('git', args, { cwd: project, windowsHide: true, stdio: 'pipe' });
  git('init', '-b', 'feature/chat-status');
  git('remote', 'add', 'origin', 'https://github.com/exemplo/chat.git');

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

    const fill = (selector, value) => app.run(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);

    await main.run(`(() => {
      const electron = process.mainModule.require('electron');
      electron.shell.openExternal = async url => { globalThis.lastExternalUrl = url; };
      const fetchOriginal = globalThis.fetch;
      globalThis.fetch = (url, options) => {
        if (!String(url).startsWith('https://api.github.com/repos/exemplo/chat/pulls?')) return fetchOriginal(url, options);
        const head = new URL(url).searchParams.get('head');
        return Promise.resolve(Response.json(head === 'exemplo:feature/chat-status' ? [7, 19].map(number => ({
          number, state: 'open', head: { ref: 'feature/chat-status', repo: { full_name: 'exemplo/chat' } },
        })) : []));
      };
      electron.dialog.showOpenDialog = async () => ({ filePaths: [${JSON.stringify(project)}] });
      return true;
    })()`);

    await waitFor(() => app.run('Boolean(document.querySelector(".projects"))'));
    if (windows) {
      // No Windows o driver só aceita agy.exe e cai no agy real instalado em %LOCALAPPDATA%; força o fixture.
      const agyShim = path.join(fixtureBin, 'agy-status.cjs');
      await fs.copyFile(agyFixture, agyShim);
      await main.run(`(() => {
        const { AntigravityDriver } = process.mainModule.require('./providers/registry.cjs');
        AntigravityDriver.prototype.detectBinaryPath = async () => ${JSON.stringify(agyShim + '.cmd')};
        AntigravityDriver.prototype.getNpmShimInvocation = async (_, args) => ({
          command: ${JSON.stringify(process.execPath)}, commandArgs: [${JSON.stringify(agyShim)}, ...args],
        });
        return true;
      })()`);
    }
    await app.run('document.querySelector(".projects summary").click()');
    await app.run('document.querySelector(".projects-menu > button").click()');
    await waitFor(() => app.run('document.querySelector(".projects summary")?.textContent.includes("Projeto")'));

    for (const { provider, label, author, prompt, expectedCommand } of [
      { provider: 'claude', label: 'claude', author: 'Claude Code', prompt: 'Iniciar conversa', expectedCommand: 'Em execução' },
      { provider: 'codex', label: 'codex', author: 'OpenAI Codex', prompt: 'Iniciar conversa', expectedCommand: 'Em execução' },
      { provider: 'antigravity', label: 'antigravity', author: 'Antigravity', prompt: 'approval mkdir test-example', expectedCommand: 'mkdir test-example' },
    ]) {
      await app.run(`(() => {
        document.querySelector('.switch button').click();
        document.querySelector('.orchestrator-mode input:not(:checked)')?.click();
        Array.from(document.querySelectorAll('.harness'))
          .find(button => button.textContent.toLowerCase().includes(${JSON.stringify(label)})).click();
      })()`);
      await waitFor(() => app.run('!document.querySelector(".launch .primary")?.disabled'));
      await app.run('document.querySelector(".launch .primary").click()');
      await waitFor(() => app.run(`document.querySelector('.orchestrator-provider-picker select')?.value === ${JSON.stringify(provider)}`));

      await waitFor(() => app.run('document.querySelector(".conversation-git strong")?.textContent === "feature/chat-status" && document.querySelectorAll(".conversation-git a").length === 2'));
      assert.deepEqual(await app.run('Array.from(document.querySelectorAll(".conversation-git a"), a => [a.textContent, a.href])'),
        [['PR #7', 'https://github.com/exemplo/chat/pull/7'], ['PR #19', 'https://github.com/exemplo/chat/pull/19']]);
      await app.run('document.querySelector(".conversation-git a:last-child").click()');
      await waitFor(() => main.run('globalThis.lastExternalUrl === "https://github.com/exemplo/chat/pull/19"'));

      assert.equal(await app.run('Boolean(document.querySelector(".conversation-status"))'), false, `${provider}: sem status quando ocioso`);
      assert.equal(await app.run('document.querySelector(".orchestrator-provider-picker").hasAttribute("data-running")'),
        false, `${provider}: picker ocioso antes do envio`);

      await fill('.orchestrator-composer textarea', prompt);
      await app.run('document.querySelector(".orchestrator-send").click()');
      await waitFor(async () => {
        if (await app.run('Boolean(document.querySelector(".conversation-approval"))')) return true;
        const activity = await app.run('document.querySelector(".conversation-history")?.innerText.slice(-350)');
        throw new Error(provider + " · " + activity);
      });

      await fill('.orchestrator-composer textarea', 'Mensagem na fila');
      await app.run('document.querySelector(".orchestrator-send").click()');
      await waitFor(() => app.run('document.querySelector(".conversation-queue")?.textContent.includes("Mensagem na fila")'));

      const state = await app.run(`(() => {
        const toolbar = document.querySelector('.conversation-toolbar');
        const views = toolbar.querySelector('.conversation-views');
        const statusInToolbar = Boolean(toolbar.querySelector('.conversation-status'));
        const status = document.querySelector('.conversation-history .conversation-status');
        const activityIcon = status?.querySelector('.conversation-spinner');
        const providerPicker = document.querySelector('.orchestrator-provider-picker');
        const pickerIcon = providerPicker?.querySelector('.ui-provider-activity-icon--sm');
        const userMessage = document.querySelector('.conversation-history .conversation-message.user');
        const toolbarRect = toolbar.getBoundingClientRect();
        const viewsRect = views.getBoundingClientRect();
        const statusRect = status?.getBoundingClientRect();
        const userRect = userMessage?.getBoundingClientRect();
        const badges = status ? Array.from(status.querySelectorAll('.conversation-status-badge')).map(node => node.textContent.trim()) : [];
        return {
          statusInToolbar,
          inHistory: Boolean(status),
          role: status?.getAttribute('role'),
          author: status?.querySelector('.conversation-author')?.textContent.trim(),
          hasSpinner: Boolean(activityIcon),
          statusProvider: status?.dataset.provider,
          statusActivity: status?.dataset.activityState,
          iconProvider: activityIcon?.dataset.provider,
          iconActivity: activityIcon?.dataset.activityState,
          orbitAnimation: activityIcon ? getComputedStyle(activityIcon, '::before').animationName : undefined,
          pickerRunning: providerPicker?.dataset.running,
          pickerProvider: pickerIcon?.dataset.provider,
          pickerActivity: pickerIcon?.dataset.activityState,
          command: status?.querySelector('.conversation-command')?.textContent.trim(),
          badges,
          belowUserMessage: Boolean(statusRect && userRect && statusRect.top >= userRect.bottom - 1),
          aboveToolbar: Boolean(statusRect && statusRect.bottom <= toolbarRect.top + 1),
          viewsCentered: Math.abs((viewsRect.left + viewsRect.width / 2) - (toolbarRect.left + toolbarRect.width / 2)) <= 2,
        };
      })()`);

      assert.equal(state.statusInToolbar, false, `${provider}: status removido da barra inferior`);
      assert.equal(state.inHistory, true, `${provider}: status renderizado dentro do chat`);
      assert.equal(state.role, 'status', `${provider}: role="status" preservado`);
      assert.equal(state.author, author, `${provider}: autor exibido como quem está respondendo`);
      assert.equal(state.hasSpinner, true, `${provider}: spinner exibido`);
      assert.equal(state.statusProvider, provider, `${provider}: provedor do status`);
      assert.equal(state.statusActivity, 'approval', `${provider}: status aguardando permissão`);
      assert.equal(state.iconProvider, provider, `${provider}: ícone do status pertence ao provedor ativo`);
      assert.equal(state.iconActivity, 'approval', `${provider}: ícone aguardando permissão`);
      assert.equal(state.orbitAnimation, 'none', `${provider}: órbita estática durante a aprovação`);
      assert.equal(state.pickerRunning, 'true', `${provider}: picker sinaliza tarefa em execução`);
      assert.equal(state.pickerProvider, provider, `${provider}: ícone do picker pertence ao provedor ativo`);
      assert.equal(state.pickerActivity, 'running', `${provider}: ícone do picker em execução`);
      assert.equal(state.command, expectedCommand, `${provider}: texto de execução/comando exibido`);
      assert(state.badges.includes('Aguardando permissão (1)'), `${provider}: badge de permissão agrupado no chat`);
      assert(state.badges.includes('1 na fila'), `${provider}: badge de fila agrupado no chat`);
      assert.equal(state.belowUserMessage, true, `${provider}: status aparece abaixo da mensagem do usuário`);
      assert.equal(state.aboveToolbar, true, `${provider}: status fica dentro da área do chat acima da barra`);
      assert.equal(state.viewsCentered, true, `${provider}: abas Conversa/CLI permanecem centralizadas`);

      await app.run('Array.from(document.querySelectorAll(".conversation-queue button")).find(button => button.textContent === "Remover da fila").click()');
      await waitFor(() => app.run('!document.querySelector(".conversation-queue")'));
      await app.run('Array.from(document.querySelectorAll(".conversation-approval button")).find(button => button.textContent === "Permitir uma vez").click()');
      await waitFor(() => app.run('!document.querySelector(".conversation-approval") && !document.querySelector(".conversation-status")'));
      await waitFor(() => app.run(`Boolean(document.querySelector('.orchestrator-provider-picker:not([data-running]) .ui-provider-activity-icon--sm[data-activity-state="idle"]'))`));
      await fill('.orchestrator-composer textarea', 'usage-first');
      await app.run('document.querySelector(".orchestrator-send").click()');
      await waitFor(async () => {
        const counters = await app.run('document.querySelector(".conversation-token-counts")?.textContent');
        if (counters?.startsWith("Última tarefa 61")) return true;
        const activity = await app.run('document.querySelector(".conversation-history")?.innerText.slice(-280)');
        throw new Error(provider + " · " + counters + " · " + activity);
      });
      const amounts = await app.run('Array.from(document.querySelectorAll(".conversation-token-counts strong"), el => Number(el.textContent))');
      assert.deepEqual(amounts, provider === 'codex' ? [61, 31, 30] : [61, 24, 37]);
    }

    git('symbolic-ref', 'HEAD', 'refs/heads/feature/sem-pr');
    await app.run('window.dispatchEvent(new Event("focus"))');
    await waitFor(() => app.run('document.querySelector(".conversation-git strong")?.textContent === "feature/sem-pr" && !document.querySelector(".conversation-git a")'));

    console.log('Claude, Codex e Antigravity: status em execução e agrupamentos verificados dentro do chat.');
  } finally {
    app?.close();
    main?.close();
    if (processHandle && processHandle.exitCode === null) processHandle.kill();
    await fs.rm(temporary, { recursive: true, force: true, maxRetries: 5 });
  }
})().then(() => process.exit(0)).catch(error => { console.error(error); process.exit(1); });
