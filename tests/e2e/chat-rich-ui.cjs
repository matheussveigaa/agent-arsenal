const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { windows, root, waitFor, client } = require('./helpers.cjs');

(async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-chat-rich-ui-'));
  const profile = path.join(temporary, 'profile');
  const project = path.join(temporary, 'ProjetoRich');
  const fixtureBin = path.join(temporary, 'bin');
  await Promise.all([profile, project, fixtureBin].map(folder => fs.mkdir(folder, { recursive: true })));
  await fs.mkdir(path.join(project, 'src'), { recursive: true });
  await fs.writeFile(path.join(project, 'AGENTS.md'), '# Regras\nLinha 2\n');
  await fs.writeFile(path.join(project, 'src', 'feature.ts'), 'export const v = 1;\nexport const rich = true;\n');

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
  const agyShim = path.join(fixtureBin, 'agy-rich.cjs');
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

    const fill = (selector, value) => app.run(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);

    await waitFor(() => app.run('Boolean(document.querySelector(".projects"))'));
    await app.run('document.querySelector(".projects summary").click()');
    await app.run('document.querySelector(".projects-menu > button").click()');
    await waitFor(() => app.run('document.querySelector(".projects summary")?.textContent.includes("ProjetoRich")'));

    for (const { provider, label, author } of [
      { provider: 'claude', label: 'claude', author: 'Claude Code' },
      { provider: 'codex', label: 'codex', author: 'OpenAI Codex' },
      { provider: 'antigravity', label: 'antigravity', author: 'Antigravity' },
    ]) {
      await app.run(`Array.from(document.querySelectorAll('.sidebar nav button')).find(b => b.textContent.includes('Central de agentes')).click()`);
      await app.run(`(() => {
        document.querySelector('.switch button').click();
        document.querySelector('.orchestrator-mode input:not(:checked)')?.click();
        Array.from(document.querySelectorAll('.harness'))
          .find(button => button.textContent.toLowerCase().includes(${JSON.stringify(label)})).click();
      })()`);
      await fill('#session-task', 'force-urgent-turn Rich chat ' + provider);
      await waitFor(() => app.run('!document.querySelector(".launch .primary")?.disabled'));
      await app.run('document.querySelector(".launch .primary").click()');
      await waitFor(() => app.run(`document.querySelector('.orchestrator-provider-picker select')?.value === ${JSON.stringify(provider)}`));
      await waitFor(() => app.run('!document.querySelector(".orchestrator-stop")'));

      const releaseFile = path.join(fixtureBin, 'release-rich-stream-' + provider);
      await fs.rm(releaseFile, { force: true });

      await fill('.orchestrator-composer textarea', 'chat-rich-stream');
      await app.run('document.querySelector(".orchestrator-send").click()');

      // 1. Streaming Markdown ao vivo sem raw [arquivo](file:///...)
      const streamingState = await waitFor(() => app.run(`(() => {
        const msg = document.querySelector('.conversation-message.streaming');
        if (!msg) return false;
        const link = msg.querySelector('.conversation-markdown a.conversation-file-link');
        const code = msg.querySelector('.conversation-markdown code');
        const strong = msg.querySelector('.conversation-markdown strong');
        if (!link || !code || !strong) return false;
        return {
          provider: msg.dataset.provider,
          author: msg.querySelector('.conversation-author')?.textContent.trim(),
          hasIndicator: Boolean(msg.querySelector('.conversation-streaming-indicator')),
          strongText: strong.textContent,
          linkText: link.textContent,
          codeText: code.textContent,
          rawText: msg.textContent,
        };
      })()`));

      assert.equal(streamingState.provider, provider, `${provider}: streaming data-provider`);
      assert.equal(streamingState.author, author, `${provider}: streaming author`);
      assert.equal(streamingState.hasIndicator, true, `${provider}: streaming indicator`);
      assert.equal(streamingState.strongText, 'Analisando', `${provider}: streaming bold markdown`);
      assert.equal(streamingState.linkText, 'AGENTS.md:1', `${provider}: streaming link encurtado`);
      assert.equal(streamingState.codeText, 'src/feature.ts', `${provider}: streaming inline code encurtado`);
      assert.equal(streamingState.rawText.includes('file:///'), false, `${provider}: sem raw file:/// durante streaming`);
      assert.equal(streamingState.rawText.includes('[AGENTS.md]'), false, `${provider}: sem markdown cru durante streaming`);

      // Libera conclusão do turno
      await fs.writeFile(releaseFile, '');
      await waitFor(() => app.run(`!document.querySelector('.conversation-message.streaming')
        && Array.from(document.querySelectorAll('.conversation-message.assistant')).some(m => m.querySelector('.conversation-code-block'))`));

      // 2. Links, paths externos encurtados, bloco de código e botões Copiar
      const finalState = await app.run(`(() => {
        const msg = Array.from(document.querySelectorAll('.conversation-message.assistant'))
          .find(m => m.querySelector('.conversation-code-block'));
        const links = Array.from(msg.querySelectorAll('.conversation-markdown a.conversation-file-link'));
        const codeBlock = msg.querySelector('.conversation-code-block');
        const copyMsg = msg.querySelector('.conversation-copy-btn');
        const handoff = msg.querySelector('.conversation-message-actions .context-action');
        const plan = msg.querySelector('.conversation-entry-plan-btn');
        const cRect = copyMsg.getBoundingClientRect();
        const hRect = handoff.getBoundingClientRect();
        const pRect = plan.getBoundingClientRect();
        return {
          provider: msg.dataset.provider,
          author: msg.querySelector('.conversation-author')?.textContent.trim(),
          linkTexts: links.map(a => a.textContent),
          humanDataLine: links.find(a => a.textContent === 'Abrir feature')?.dataset.line,
          lang: codeBlock.querySelector('.conversation-code-lang')?.textContent.trim(),
          text: msg.querySelector('.conversation-markdown').textContent,
          alignDiffTop: Math.max(Math.abs(cRect.top - hRect.top), Math.abs(cRect.top - pRect.top)),
          alignDiffHeight: Math.max(Math.abs(cRect.height - hRect.height), Math.abs(cRect.height - pRect.height)),
          sameRadius: getComputedStyle(copyMsg).borderRadius === getComputedStyle(handoff).borderRadius,
          sameFontSize: getComputedStyle(copyMsg).fontSize === getComputedStyle(handoff).fontSize,
        };
      })()`);

      assert.equal(finalState.provider, provider);
      assert.equal(finalState.author, author);
      assert(finalState.linkTexts.includes('AGENTS.md:2'), `${provider}: link raw encurtado (${JSON.stringify(finalState.linkTexts)})`);
      assert(finalState.linkTexts.includes('Abrir feature'), `${provider}: link humano preservado`);
      assert.equal(finalState.humanDataLine, ':2', `${provider}: data-line no link humano`);
      assert.equal(finalState.lang, 'ts', `${provider}: linguagem do bloco de código`);
      assert(finalState.text.includes('…/tests/e2e/workflow-generator-ui.cjs:15'), `${provider}: worktree Windows encurtado`);
      assert(finalState.text.includes('…/src/helper.ts'), `${provider}: worktree POSIX encurtado`);
      assert.equal(finalState.text.includes('AppData'), false, `${provider}: não expõe AppData`);
      assert.equal(finalState.text.includes('/home/dev/worktrees'), false, `${provider}: não expõe /home/dev/worktrees`);
      assert(finalState.alignDiffTop <= 1, `${provider}: Copiar alinhado verticalmente`);
      assert(finalState.alignDiffHeight <= 1, `${provider}: Copiar com mesma altura`);
      assert.equal(finalState.sameRadius, true);
      assert.equal(finalState.sameFontSize, true);

      // Copiar bloco de código e copiar mensagem
      await app.run(`Array.from(document.querySelectorAll('.conversation-message.assistant'))
        .find(m => m.querySelector('.conversation-code-block'))
        .querySelector('.conversation-code-copy').click()`);
      await waitFor(() => app.run(`Array.from(document.querySelectorAll('.conversation-message.assistant'))
        .find(m => m.querySelector('.conversation-code-block'))
        .querySelector('.conversation-code-copy')?.textContent.includes('Copiado')`));

      await app.run(`Array.from(document.querySelectorAll('.conversation-message.assistant'))
        .find(m => m.querySelector('.conversation-code-block'))
        .querySelector('.conversation-copy-btn').click()`);
      await waitFor(() => app.run(`Array.from(document.querySelectorAll('.conversation-message.assistant'))
        .find(m => m.querySelector('.conversation-code-block'))
        .querySelector('.conversation-copy-btn')?.textContent.includes('Copiado')`));

      // Clique em link abre no CodeViewer
      await app.run(`Array.from(document.querySelectorAll('.conversation-message.assistant .conversation-file-link'))
        .find(a => a.textContent === 'Abrir feature').click()`);
      await waitFor(() => app.run(`document.querySelector('.code-workbench .code-tab.active')?.getAttribute('title') === 'src/feature.ts'`));

      // Volta para Central de agentes e abre atividade de arquivo se existir
      await app.run(`Array.from(document.querySelectorAll('.sidebar nav button')).find(b => b.textContent.includes('Central de agentes')).click()`);
      await waitFor(() => app.run('Boolean(document.querySelector(".conversation-history"))'));
      const hasTools = await app.run('Boolean(document.querySelector(".conversation-tools summary"))');
      if (hasTools) {
        await app.run('document.querySelector(".conversation-tools summary").click()');
        const toolPathText = await waitFor(() => app.run(`document.querySelector('.conversation-tools[open] .activity-path')?.textContent`));
        assert.equal(toolPathText.includes(temporary), false, `${provider}: atividade não mostra caminho temporário absoluto`);
      }

      // 3. Verifica CanvasSummary encurtado
      await app.run(`Array.from(document.querySelectorAll('.sidebar nav button')).find(b => b.textContent.includes('Canvas')).click()`);
      await waitFor(() => app.run('Boolean(document.querySelector(".agent-canvas-card"))'));
      for (let i = 0; i < 10 && await app.run('document.querySelector(".agent-canvas-world").dataset.detail === "full"'); i++) {
        await app.run(`document.querySelector('.canvas-dock [aria-label="Diminuir zoom"]').click()`);
      }
      await waitFor(() => app.run('document.querySelector(".agent-canvas-world")?.dataset.detail === "summary"'));
      const canvasText = await waitFor(() => app.run(`(() => {
        const cards = Array.from(document.querySelectorAll('.agent-canvas-card'));
        const card = cards.find(c => c.getAttribute('aria-label')?.includes(${JSON.stringify('Rich chat ' + provider)}));
        return card?.querySelector('.canvas-chat-activity .canvas-activity-body')?.textContent ?? false;
      })()`));
      assert.equal(canvasText.includes('AppData'), false, `${provider}: CanvasSummary não mostra AppData`);
      assert.equal(canvasText.includes('/home/dev/worktrees'), false, `${provider}: CanvasSummary não mostra /home/dev/worktrees`);
    }

    console.log('Claude, Codex e Antigravity: streaming Markdown, encurtamento de caminhos, CodeViewer, Copiar e Canvas verificados.');
  } finally {
    app?.close();
    main?.close();
    if (processHandle && processHandle.exitCode === null) processHandle.kill();
    await fs.rm(temporary, { recursive: true, force: true, maxRetries: 5 });
  }
})().then(() => process.exit(0)).catch(error => { console.error(error); process.exit(1); });
