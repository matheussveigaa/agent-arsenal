const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { windows, root, waitFor, client } = require('./helpers.cjs');

(async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-telemetry-e2e-'));
  const profile = path.join(temporary, 'profile');
  const project = path.join(temporary, 'ProjetoTelemetria');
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
  if (!windows) {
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
    if (windows) {
      await main.run(`(() => {
        process.mainModule.require('electron').BrowserWindow.getAllWindows().forEach(w => w.webContents.setBackgroundThrottling(false));
        // The Windows driver only detects native agy executables. Use the fixture for every turn.
        const { AntigravityDriver } = process.mainModule.require('./providers/registry.cjs');
        AntigravityDriver.prototype.detectBinaryPath = async () => ${JSON.stringify(path.join(fixtureBin, 'agy.cmd'))};
        AntigravityDriver.prototype.getNpmShimInvocation = async (_, args) => ({
          command: ${JSON.stringify(process.execPath)}, commandArgs: [${JSON.stringify(agyFixture)}, ...args],
        });
        return true;
      })()`);
    }

    await main.run(`(() => {
      process.mainModule.require('electron').dialog.showOpenDialog = async () => ({ filePaths: [${JSON.stringify(project)}] });
      return true;
    })()`);

    // Selecionar projeto
    await waitFor(() => app.run('Boolean(document.querySelector(".projects summary"))'));
    await app.run('document.querySelector(".projects summary").click()');
    await app.run('document.querySelector(".projects-menu > button").click()');
    await waitFor(() => app.run('document.querySelector(".projects summary")?.textContent.includes("ProjetoTelemetria")'));

    // Executar um turno real em cada provedor (Claude, Codex, Antigravity)
    for (const [provider, label] of [
      ['claude', 'claude'],
      ['codex', 'codex'],
      ['antigravity', 'antigravity'],
    ]) {
      await app.run(`(() => {
        document.querySelector('.switch button').click();
        document.querySelector('.orchestrator-mode input:not(:checked)')?.click();
        Array.from(document.querySelectorAll('.harness'))
          .find(button => button.textContent.toLowerCase().includes(${JSON.stringify(label)})).click();
      })()`);
      await waitFor(() => app.run('!document.querySelector(".launch .primary")?.disabled'));
      await app.run('document.querySelector(".launch .primary").click()');
      await waitFor(() => app.run(`(() => {
        const select = document.querySelector('.orchestrator-provider-picker select');
        return Boolean(select && select.value === ${JSON.stringify(provider)});
      })()`));

      await app.run(`(() => {
        const input = document.querySelector('.orchestrator-composer textarea');
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
        setter.call(input, 'usage-first');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await app.run('document.querySelector(".orchestrator-send").click()');

      // Aguardar a resposta e o registro de tokens na conversa
      await waitFor(() => app.run(`(() => {
        const counts = document.querySelector('.conversation-token-counts')?.textContent ?? '';
        const nums = counts.match(/[1-9][0-9.]*/g);
        return Boolean(nums && nums.length > 0 && document.querySelectorAll('.conversation-message.assistant').length > 0);
      })()`));
    }

    // Navegar para a tela de Telemetria
    await app.run('Array.from(document.querySelectorAll("nav button")).find(b => b.textContent.includes("Telemetria")).click()');
    // Abre na hora com o que estiver em cache (stale-while-revalidate): nunca fica preso em "Coletando…".
    await waitFor(() => app.run('Boolean(document.querySelector(".telemetry-view [data-telemetry-kpi=\'app-memory\']"))'), { attempts: 40 });
    // Disco/sessões são varridos em background; a tela converge sozinha para o estado atualizado.
    await waitFor(() => app.run('document.querySelector(".telemetry-view")?.getAttribute("data-telemetry-scan") === "fresh"'));
    assert.equal(await app.run('Boolean(document.querySelector("[data-telemetry-scan-badge]"))'), false, 'selo de atualização some quando a varredura termina');
    assert.equal(await app.run('Boolean(document.querySelector(".telemetry-view .ui-skeleton"))'), false, 'skeleton some quando há dados');

    const ui = await app.run(`(() => {
      const kpi = id => document.querySelector('[data-telemetry-kpi="' + id + '"] .telemetry-kpi-value')?.textContent?.trim() ?? '';
      const pathText = id => document.querySelector('[data-telemetry-path="' + id + '"] .telemetry-path-code')?.textContent?.trim() ?? '';
      const providers = Array.from(document.querySelectorAll('[data-telemetry-provider]')).map(el => ({
        id: el.getAttribute('data-telemetry-provider'),
        tokensText: el.querySelectorAll('.telemetry-stat-box strong')[0]?.textContent?.trim() ?? '',
        sessionsText: el.querySelectorAll('.telemetry-stat-box strong')[1]?.textContent?.trim() ?? '',
        text: el.textContent ?? '',
      }));
      return {
        breadcrumb: document.querySelector('.breadcrumb')?.textContent?.trim() ?? '',
        appMemory: kpi('app-memory'),
        systemMemory: kpi('system-memory'),
        providerTokens: kpi('provider-tokens'),
        diskSpace: kpi('disk-space'),
        userDataPath: pathText('user-data'),
        contextMemoryPath: pathText('context-memory'),
        currentProjectMemoryPath: pathText('current-project-memory'),
        providers,
        processRows: document.querySelectorAll('.telemetry-two-col .telemetry-table')[0]?.querySelectorAll('tbody tr').length ?? 0,
        activeSessionRows: document.querySelectorAll('.telemetry-two-col .telemetry-table')[1]?.querySelectorAll('tbody tr').length ?? 0,
        hasProjectRow: Boolean(Array.from(document.querySelectorAll('[data-telemetry-project]')).find(row => row.textContent.includes('ProjetoTelemetria'))),
      };
    })()`);

    assert.ok(ui.breadcrumb.includes('TELEMETRIA'), `breadcrumb deve indicar TELEMETRIA (${ui.breadcrumb})`);
    assert.ok(ui.appMemory && ui.appMemory !== '0 B', `memória do app deve ser exibida (${ui.appMemory})`);
    assert.ok(ui.systemMemory.includes('/'), `memória da máquina deve mostrar uso/total (${ui.systemMemory})`);
    assert.ok(!ui.providerTokens.startsWith('0 '), `total de tokens deve ser > 0 (${ui.providerTokens})`);
    assert.ok(ui.diskSpace && ui.diskSpace !== '0 B', `espaço em disco deve ser > 0 (${ui.diskSpace})`);

    assert.equal(path.resolve(ui.userDataPath), path.resolve(profile), 'caminho de configurações deve corresponder ao userData');
    assert.equal(path.resolve(ui.contextMemoryPath), path.resolve(profile, 'context-memory'), 'caminho de memórias deve corresponder ao context-memory');
    assert.ok(ui.currentProjectMemoryPath.includes('context-memory'), 'caminho de memórias do projeto atual deve ser exibido');

    assert.deepEqual(ui.providers.map(p => p.id).sort(), ['antigravity', 'claude', 'codex']);
    for (const provider of ui.providers) {
      const tokens = Number(provider.tokensText.replace(/\./g, ''));
      const sessions = Number(provider.sessionsText.replace(/\./g, ''));
      assert.ok(tokens > 0, `${provider.id} deve exibir tokens > 0 na tela de telemetria (atual: ${provider.tokensText})`);
      assert.ok(sessions >= 1, `${provider.id} deve exibir >= 1 sessão na tela de telemetria (atual: ${provider.sessionsText})`);
      assert.ok(provider.text.includes('ProjetoTelemetria'), `${provider.id} deve listar consumo por projeto`);
    }

    assert.ok(ui.processRows >= 1, 'tabela de processos Electron deve listar processos');
    assert.ok(ui.activeSessionRows >= 3, `tabela de sessões ativas deve listar as 3 sessões (atual: ${ui.activeSessionRows})`);
    assert.equal(ui.hasProjectRow, true, 'tabela de memórias por projeto deve listar ProjetoTelemetria');

    // "Atualizar agora" força varredura completa e termina atualizado, sem erro.
    await app.run('Array.from(document.querySelectorAll(".telemetry-toolbar-actions button")).find(b => b.textContent.includes("Atualizar agora")).click()');
    await waitFor(() => app.run('!Array.from(document.querySelectorAll(".telemetry-toolbar-actions button")).find(b => b.textContent.includes("agora") || b.textContent.includes("Atualizando"))?.disabled && document.querySelector(".telemetry-view")?.getAttribute("data-telemetry-scan") === "fresh"'));
    assert.equal(await app.run('Boolean(document.querySelector(".telemetry-view [role=\'alert\']"))'), false, 'atualizar agora não deve exibir erro');

    // Reabrir a aba reaproveita o cache: já mostra dados no primeiro quadro, sem skeleton.
    await app.run('document.querySelector(".workspace-nav button").click()');
    await waitFor(() => app.run('!document.querySelector(".telemetry-view")'));
    await app.run('Array.from(document.querySelectorAll("nav button")).find(b => b.textContent.includes("Telemetria")).click()');
    await waitFor(() => app.run('Boolean(document.querySelector(".telemetry-view [data-telemetry-kpi=\'app-memory\']"))'), { attempts: 40 });
    assert.equal(await app.run('Boolean(document.querySelector(".telemetry-view .ui-skeleton"))'), false, 'reabertura usa cache, sem skeleton');
    assert.ok(await app.run('(document.querySelector("[data-telemetry-kpi=\'provider-tokens\'] .telemetry-kpi-value")?.textContent ?? "").trim() !== "…"'), 'tokens exibidos na reabertura');

    // Testar botão "Atualizar limites" e validar limites exibidos para todos os provedores
    await app.run('Array.from(document.querySelectorAll(".telemetry-toolbar-actions button")).find(b => b.textContent.includes("Atualizar limites")).click()');
    await waitFor(() => app.run('!Array.from(document.querySelectorAll(".telemetry-toolbar-actions button")).find(b => b.textContent.includes("limites"))?.disabled'));
    assert.equal(await app.run('Boolean(document.querySelector(".telemetry-view [role=\'alert\']"))'), false, 'atualizar limites não deve exibir erro');
    const limitsAfterRefresh = await app.run(`Array.from(document.querySelectorAll('[data-telemetry-provider]')).map(el => ({
      id: el.getAttribute('data-telemetry-provider'),
      text: el.textContent ?? '',
    }))`);
    for (const provider of limitsAfterRefresh) {
      assert.ok(provider.text.includes('restante'), `${provider.id} deve exibir limites da conta após atualizar (texto: ${provider.text})`);
    }

    assert.equal(await app.run('document.querySelectorAll("[data-telemetry-quota-state=active]").length'), limitsAfterRefresh.length);
    // Remontar a tela depois da janela semanal, sem alterar o relógio do SO nem os dados persistidos.
    await app.run('document.querySelector(".workspace-nav button").click()');
    await waitFor(() => app.run('!document.querySelector(".telemetry-view")'));
    await app.run(`(() => {
      const now = Date.now;
      Date.now = () => now() + 8 * 86400000;
      document.querySelectorAll('.workspace-nav button').forEach(button => {
        if (button.textContent.includes('Telemetria')) button.click();
      });
    })()`);
    await waitFor(() => app.run('!!document.querySelector("[data-telemetry-provider=antigravity] [data-telemetry-quota-state=expired]")'));
    assert.equal(await app.run('document.querySelector("[data-telemetry-provider=antigravity]").textContent.includes("restante")'), false);

    console.log('Claude, Codex e Antigravity: tela de Telemetria (memória, provedores, pastas e disco) verificada ponta a ponta.');
  } finally {
    app?.close();
    main?.close();
    if (processHandle && processHandle.exitCode === null) processHandle.kill();
    await fs.rm(temporary, { recursive: true, force: true, maxRetries: 5 });
  }
})().then(() => process.exit(0)).catch(error => { console.error(error); process.exit(1); });
