const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { windows, root, waitFor, client } = require('./helpers.cjs');

(async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-token-usage-modal-ui-'));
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

    const fill = (selector, value) => app.run(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);

    await main.run(`(() => {
      const electron = process.mainModule.require('electron');
      electron.dialog.showOpenDialog = async () => ({ filePaths: [${JSON.stringify(project)}] });
      return true;
    })()`);

    await waitFor(() => app.run('Boolean(document.querySelector(".projects"))'));
    if (windows) {
      const agyShim = path.join(fixtureBin, 'agy-tokens.cjs');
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

    for (const { provider, label, orchInput, orchOutput } of [
      { provider: 'claude', label: 'claude', orchInput: 24, orchOutput: 37 },
      { provider: 'codex', label: 'codex', orchInput: 31, orchOutput: 30 },
      { provider: 'antigravity', label: 'antigravity', orchInput: 24, orchOutput: 37 },
    ]) {
      // 1. Lança orquestrador integrado
      await app.run(`(() => {
        document.querySelector('.switch button').click();
        document.querySelector('.orchestrator-mode input:not(:checked)')?.click();
        Array.from(document.querySelectorAll('.harness'))
          .find(button => button.textContent.toLowerCase().includes(${JSON.stringify(label)})).click();
      })()`);
      await waitFor(() => app.run('!document.querySelector(".launch .primary")?.disabled'));
      await app.run('document.querySelector(".launch .primary").click()');
      await waitFor(() => app.run(`document.querySelector('.orchestrator-provider-picker select')?.value === ${JSON.stringify(provider)}`));

      // 2. Executa turno no orquestrador para registrar 61 tokens
      await fill('.orchestrator-composer textarea', 'usage-first');
      await app.run('document.querySelector(".orchestrator-send").click()');
      await waitFor(() => app.run(`document.querySelector(".conversation-token-counts")?.textContent?.startsWith("Última tarefa 61")`));

      const orchestratorId = await app.run(`(async () => {
        const ctx = await window.arsenal.readContext(${JSON.stringify(project)}, 'geral');
        return ctx.agents.find(agent => agent.driver === ${JSON.stringify(provider)} && agent.mode === 'interactive')?.id;
      })()`);
      assert.ok(orchestratorId, `${provider}: orquestrador deve estar registrado no contexto`);

      // 3. Lança subagente vinculado pelo formulário
      await app.run(`(() => {
        Array.from(document.querySelectorAll('.switch button'))
          .find(button => button.textContent.includes('Subagente')).click();
        Array.from(document.querySelectorAll('.harness'))
          .find(button => button.textContent.toLowerCase().includes(${JSON.stringify(label)})).click();
      })()`);
      await waitFor(() => app.run(`Boolean(document.querySelector('#parent-agent'))`));
      await app.run(`(() => {
        const select = document.querySelector('#parent-agent');
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, ${JSON.stringify(orchestratorId)});
        select.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      const subagentPrompt = `Subagente tokens ${provider}`;
      await fill('#session-task', subagentPrompt);
      await waitFor(() => app.run('!document.querySelector(".launch .primary")?.disabled'));
      await app.run('document.querySelector(".launch .primary").click()');

      // 4. Valida tokens próprios no chat do subagente (total 30 = entrada 18 + saída 12)
      await waitFor(() => app.run(`document.querySelector('.orchestrator-pane')?.getAttribute('aria-label') === 'Conversa do subagente'`));
      await waitFor(() => app.run(`document.querySelector(".conversation-token-counts")?.textContent?.startsWith("Última tarefa 30")`));
      const subAmounts = await app.run('Array.from(document.querySelectorAll(".conversation-token-counts strong"), el => Number(el.textContent))');
      assert.deepEqual(subAmounts, [30, 18, 12], `${provider}: totalizadores do subagente devem refletir entrada=18 e saída=12`);

      // Abre modal no subagente e fecha com Escape
      await app.run('document.querySelectorAll(".conversation-token-trigger")[0].click()');
      await waitFor(() => app.run('Boolean(document.querySelector("dialog[open].token-usage-modal"))'));
      const subModalTitle = await app.run('document.querySelector("dialog[open].token-usage-modal h2")?.textContent');
      assert.equal(subModalTitle, 'Consumo de tokens · Subagente');
      await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
      await waitFor(() => app.run('!document.querySelector("dialog[open].token-usage-modal")'));

      // 5. Volta ao orquestrador desta iteração e aguarda entrega do repasse + soma nos totalizadores
      await app.run(`(() => {
        const subButton = Array.from(document.querySelectorAll('.agent-children .agent-open'))
          .find(el => el.textContent.includes(${JSON.stringify(subagentPrompt)}));
        const branch = subButton?.closest('.agent-branch');
        const parentButton = branch?.querySelector('.agent-root .agent-open');
        parentButton?.click();
      })()`);
      await waitFor(() => app.run(`document.querySelector('.orchestrator-pane')?.getAttribute('aria-label') === 'Orquestrador integrado' && document.querySelector('.orchestrator-provider-picker select')?.value === ${JSON.stringify(provider)}`));

      // Aguarda conclusão do turno automático de repasse para leitura estável dos totalizadores
      await waitFor(async () => {
        const chat = await app.run(`window.arsenal.readConversation(${JSON.stringify(project)}, 'geral', ${JSON.stringify(orchestratorId)})`);
        return !chat.running && chat.entries.some(entry => entry.kind === 'handoff');
      });

      const expectedInput = orchInput + 18;
      const expectedOutput = orchOutput + 12;
      const expectedOrchTotal = provider === 'antigravity' ? 81 : 61;
      const expectedCombinedTotal = expectedOrchTotal + 30;
      await waitFor(async () => {
        const values = await app.run('Array.from(document.querySelectorAll(".conversation-token-counts strong"), el => Number(el.textContent))');
        return values[1] === expectedInput && values[2] === expectedOutput;
      });

      // 6. Clica em cada um dos 3 totalizadores do orquestrador e valida discriminação + Escape
      for (let idx = 0; idx < 3; idx++) {
        await app.run(`document.querySelectorAll(".conversation-token-trigger")[${idx}].click()`);
        await waitFor(() => app.run('Boolean(document.querySelector("dialog[open].token-usage-modal"))'));
        const modalInfo = await app.run(`(() => {
          const modal = document.querySelector("dialog[open].token-usage-modal");
          const title = modal.querySelector("h2")?.textContent?.trim();
          const metrics = Array.from(modal.querySelectorAll(".token-usage-metric-value")).map(el => el.textContent.trim());
          const orchCard = modal.querySelector('[data-role="orchestrator"]')?.textContent ?? '';
          const subCard = modal.querySelector('[data-role="subagents"]')?.textContent ?? '';
          const subItems = Array.from(modal.querySelectorAll(".token-usage-subagent-item")).map(el => el.textContent);
          return { title, metrics, orchCard, subCard, subItems };
        })()`);
        assert.equal(modalInfo.title, 'Consumo de tokens');
        assert.ok(modalInfo.metrics[0].startsWith(String(expectedCombinedTotal)), `${provider}: total geral deve ser ${expectedCombinedTotal} (recebido: ${modalInfo.metrics[0]})`);
        assert.ok(modalInfo.orchCard.includes(String(expectedOrchTotal)), `${provider}: card orquestrador deve mostrar ${expectedOrchTotal}`);
        assert.ok(modalInfo.subCard.includes('30'), `${provider}: card subagentes deve mostrar 30`);
        assert.equal(modalInfo.subItems.length >= 1, true, `${provider}: lista deve incluir o subagente`);
        assert.ok(modalInfo.subItems.some(text => text.includes(subagentPrompt) && text.includes('30')), `${provider}: item do subagente com consumo`);

        await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
        await waitFor(() => app.run('!document.querySelector("dialog[open].token-usage-modal")'));
      }

      // 7. Abre o chat do subagente diretamente pelo botão do modal
      await app.run('document.querySelectorAll(".conversation-token-trigger")[0].click()');
      await waitFor(() => app.run('Boolean(document.querySelector("dialog[open].token-usage-modal .token-usage-open-chat"))'));
      await app.run('document.querySelector("dialog[open].token-usage-modal .token-usage-open-chat").click()');
      await waitFor(() => app.run('!document.querySelector("dialog[open].token-usage-modal")'));
      await waitFor(() => app.run(`document.querySelector('.orchestrator-pane')?.getAttribute('aria-label') === 'Conversa do subagente'`));
    }

    console.log('Claude, Codex e Antigravity: contabilização de subagentes, totalizadores somados e modal validados.');
  } finally {
    app?.close();
    main?.close();
    if (processHandle && processHandle.exitCode === null) processHandle.kill();
    await fs.rm(temporary, { recursive: true, force: true, maxRetries: 5 });
  }
})().then(() => process.exit(0)).catch(error => { console.error(error); process.exit(1); });
