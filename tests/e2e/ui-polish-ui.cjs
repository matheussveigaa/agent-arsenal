const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { windows, root, waitFor, client } = require('./helpers.cjs');

(async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-ui-polish-'));
  const profile = path.join(temporary, 'profile');
  const project = path.join(temporary, 'ProjetoUI');
  const fixtureBin = path.join(temporary, 'bin');
  await Promise.all([profile, project, fixtureBin].map(folder => fs.mkdir(folder, { recursive: true })));
  await fs.writeFile(path.join(project, 'exemplo.ts'), 'export const valor = 1;\n');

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
      return true;
    })()`);

    // 1. Projects menu closes on outside click and Escape
    await waitFor(() => app.run('Boolean(document.querySelector(".projects"))'));
    await app.run('document.querySelector(".projects summary").click()');
    assert.equal(await app.run('document.querySelector(".projects").open'), true, 'menu de projetos abre');
    await app.run('document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))');
    await waitFor(() => app.run('!document.querySelector(".projects").open'));
    await app.run('document.querySelector(".projects summary").click()');
    assert.equal(await app.run('document.querySelector(".projects").open'), true, 'menu de projetos reabre');
    await app.run('document.querySelector(".breadcrumb").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }))');
    await waitFor(() => app.run('!document.querySelector(".projects").open'));

    // Select project
    await app.run('document.querySelector(".projects summary").click()');
    await app.run('document.querySelector(".projects-menu > button").click()');
    await waitFor(() => app.run('document.querySelector(".projects summary")?.textContent.includes("ProjetoUI")'));

    // 2. Orchestrator checkbox typography & label scoping
    const checkboxStyle = await app.run(`(() => {
      const label = document.querySelector('.orchestrator-mode');
      const style = getComputedStyle(label);
      return { fontSize: parseFloat(style.fontSize), letterSpacing: style.letterSpacing };
    })()`);
    assert(checkboxStyle.fontSize >= 12, `fonte do checkbox .orchestrator-mode deve ser >= 12px (atual: ${checkboxStyle.fontSize}px)`);

    // 3. Paridade entre Claude, Codex e Antigravity: toolbar flex, scroll-wrap, esforco PT-BR e cor neutra no MCP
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
        return Boolean(select && select.value === ${JSON.stringify(provider)} && document.querySelector('.conversation-scroll-wrap'));
      })()`));

      // Verify toolbar centers views in wide viewport
      const toolbarCentered = await app.run(`(() => {
        const bar = document.querySelector('.conversation-toolbar').getBoundingClientRect();
        const views = document.querySelector('.conversation-views').getBoundingClientRect();
        return Math.abs((views.left + views.width / 2) - (bar.left + bar.width / 2)) <= 4;
      })()`);
      assert.equal(toolbarCentered, true, `${provider}: .conversation-views deve permanecer centralizado`);

      // Open model popover and check Portuguese effort labels
      await app.run('document.querySelector(".orchestrator-composer-actions .conversation-model-status button")?.click()');
      await waitFor(() => app.run('Boolean(document.querySelector(".conversation-model .model-fields"))'));
      const effortTexts = await app.run(`Array.from(document.querySelectorAll('.conversation-model .model-fields select')[1]?.options ?? []).map(o => o.textContent.trim())`);
      assert(effortTexts.includes('Baixo') && effortTexts.includes('Médio') && effortTexts.includes('Alto'),
        `${provider}: rótulos de esforço devem estar em português (${JSON.stringify(effortTexts)})`);
      await app.run('Array.from(document.querySelectorAll(".conversation-model .model-toolbar button")).find(b => b.textContent.includes("Cancelar"))?.click()');

      // Open MCP help in composer and verify paragraph color is not error salmon (#f7c8b9 -> rgb(247, 200, 185))
      await app.run('document.querySelector(".orchestrator-integrations-toggle").click()');
      await waitFor(() => app.run('Boolean(document.querySelector(".orchestrator-integration-actions"))'));
      await app.run('Array.from(document.querySelectorAll(".orchestrator-integration-actions button")).find(b => b.textContent.trim() === "MCP").click()');
      await waitFor(() => app.run('Boolean(document.querySelector(".chat-integrations p"))'));
      const mcpColor = await app.run('getComputedStyle(document.querySelector(".chat-integrations p")).color');
      assert.notEqual(mcpColor, 'rgb(247, 200, 185)', `${provider}: texto informativo MCP não deve usar cor de erro`);
      await app.run('document.querySelector(".orchestrator-integrations-toggle").click()');
    }

    // 4. Workflows: SVG graph & dirty confirmation dialog
    await app.run('Array.from(document.querySelectorAll("nav button")).find(b => b.textContent.includes("Workflows")).click()');
    await waitFor(() => app.run('Boolean(document.querySelector(".workflow-editor"))'));
    await app.run('Array.from(document.querySelectorAll(".workflow-editor button")).find(b => b.textContent.includes("Novo workflow")).click()');
    await waitFor(() => app.run('Boolean(document.querySelector(".workflow-graph svg.workflow-edges"))'));
    assert.equal(await app.run('Boolean(document.querySelector(".workflow-graph canvas"))'), false, 'WorkflowGraph deve usar SVG em vez de canvas');

    // Edit workflow name to make it dirty, then click "Novo workflow" and expect ConfirmDialog
    await app.run(`(() => {
      const input = document.querySelector('.workflow-editor input');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, 'Fluxo alterado');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await app.run('Array.from(document.querySelectorAll(".workflow-editor button")).find(b => b.textContent.includes("Novo workflow")).click()');
    await waitFor(() => app.run('Boolean(document.querySelector("dialog.ui-confirm"))'));
    const confirmTitle = await app.run('document.querySelector("dialog.ui-confirm h2")?.textContent.trim()');
    assert.equal(confirmTitle, 'Descartar alterações não salvas?', 'WorkflowEditor deve confirmar descarte de alterações');
    await app.run('Array.from(document.querySelectorAll("dialog.ui-confirm button")).find(b => b.textContent.includes("Cancelar")).click()');
    await waitFor(() => app.run('!document.querySelector("dialog.ui-confirm")'));

    console.log('Claude, Codex e Antigravity: melhorias de UI (shell, orquestrador, workflows) verificadas na interface.');
  } finally {
    app?.close();
    main?.close();
    if (processHandle && processHandle.exitCode === null) processHandle.kill();
    await fs.rm(temporary, { recursive: true, force: true, maxRetries: 5 });
  }
})().then(() => process.exit(0)).catch(error => { console.error(error); process.exit(1); });
