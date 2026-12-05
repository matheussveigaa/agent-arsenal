const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const windows = process.platform === 'win32';
const root = windows ? path.resolve(__dirname, '..') : '/root/arsenal-build';
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(get) {
  let lastError;
  for (let attempt = 0; attempt < 100; attempt++) {
    try { const value = await get(); if (value) return value; } catch (error) { lastError = error; }
    await pause(150);
  }
  throw new Error('Timed out: ' + get + ' ' + (lastError?.message || ''));
}

async function client(url) {
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let counter = 0;
  return {
    close: () => ws.close(),
    run(expression) { return this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); },
    send(method, params) {
      const id = ++counter;
      return new Promise((resolve, reject) => {
        const listener = message => {
          const reply = JSON.parse(message.data);
          if (reply.id !== id) return;
          ws.removeEventListener('message', listener);
          const error = reply.error || reply.result?.exceptionDetails;
          if (error) reject(new Error((params.expression || method) + '\n' + JSON.stringify(error)));
          else resolve(reply.result.result?.value);
        };
        ws.addEventListener('message', listener);
        ws.send(JSON.stringify({ id, method, params }));
      });
    },
  };
}

async function verifyScrollbars(app, provider, selectors) {
  await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 0, y: 0 });
  for (const selector of selectors) {
    const style = await app.run(`(() => {
      const element = document.querySelector(${JSON.stringify(selector)});
      const scrollbar = getComputedStyle(element, '::-webkit-scrollbar');
      const thumb = getComputedStyle(element, '::-webkit-scrollbar-thumb');
      return {
        width: scrollbar.width,
        height: scrollbar.height,
        color: thumb.backgroundColor,
        radius: thumb.borderRadius,
        nativeWidth: getComputedStyle(element).scrollbarWidth,
      };
    })()`);
    assert.deepEqual(style, {
      width: '10px', height: '10px', color: 'rgb(99, 116, 106)', radius: '999px', nativeWidth: 'auto',
    }, `${provider}: ${selector}`);
  }
}

async function terminalSplit(app) {
  const layout = await app.run(`(() => {
    const workspace = document.querySelector('.workspace-scroll');
    const terminal = document.querySelector('.terminal-mount');
    const divider = terminal.querySelector('[role=separator]')?.getBoundingClientRect();
    return {
      workspaceHeight: workspace.getBoundingClientRect().height,
      workspaceBottom: workspace.getBoundingClientRect().bottom,
      terminalTop: terminal.getBoundingClientRect().top,
      terminalHeight: terminal.getBoundingClientRect().height,
      overflow: getComputedStyle(workspace).overflowY,
      overlayControl: Boolean(terminal.querySelector('[aria-label="Sobrepor ao conteúdo"]')),
      divider: divider && { x: Math.floor(divider.x + divider.width / 2), y: Math.floor(divider.y + divider.height / 2) },
    };
  })()`);
  assert.equal(layout.workspaceBottom, layout.terminalTop);
  assert(layout.workspaceHeight >= 160);
  assert.equal(layout.overflow, 'auto');
  assert.equal(layout.overlayControl, false);
  return layout;
}

async function verifyTerminalResize(app) {
  const initial = await terminalSplit(app);
  const { x, y } = initial.divider;
  assert(await app.run(`document.elementFromPoint(${x}, ${y})?.matches('.terminal-resize')`));
  await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
  await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y: y + 24, button: 'left', buttons: 1 });
  const resized = await waitFor(async () => {
    const layout = await terminalSplit(app);
    return layout.terminalHeight === initial.terminalHeight - 24 && layout;
  });
  await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y: y + 24, button: 'left', buttons: 0, clickCount: 1 });
  assert.equal(resized.workspaceHeight, initial.workspaceHeight + 24);

  await app.run('document.querySelector(".terminal-resize").focus()');
  await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowUp', code: 'ArrowUp' });
  await app.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowUp', code: 'ArrowUp' });
  assert.equal((await terminalSplit(app)).terminalHeight, initial.terminalHeight);

  await app.run('document.querySelector(\'[aria-label="Maximizar altura"]\').click()');
  assert.equal((await terminalSplit(app)).workspaceHeight, 160);
  await app.run('document.querySelector(\'[aria-label="Restaurar altura"]\').click()');
  await app.run('document.querySelector(\'[aria-label="Recolher painel"]\').click()');
  assert.equal((await terminalSplit(app)).terminalHeight, 39);
  await app.run('document.querySelector(\'[aria-label="Expandir painel"]\').click()');
  assert.equal((await terminalSplit(app)).terminalHeight, initial.terminalHeight);
}

(async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-persistence-'));
  const profile = path.join(temporary, 'profile');
  const alpha = path.join(temporary, 'Alpha');
  const beta = path.join(temporary, 'Beta');
  const fixtureBin = path.join(temporary, 'bin');
  await Promise.all([profile, alpha, beta, fixtureBin].map(folder => fs.mkdir(folder)));
  await fs.writeFile(path.join(alpha, 'AGENTS.md'), 'PROJECT_RULE_MARKER');
  await fs.mkdir(path.join(alpha, '.arsenal', 'skills'), { recursive: true });
  await fs.writeFile(path.join(alpha, '.arsenal', 'skills', 'multi-a.md'), '---\nname: Skill multi teste A\ndescription: teste\n---\nInstrução A');
  const localSkill = path.join(alpha, '.arsenal', 'skills');
  if (windows) {
    await fs.writeFile(path.join(localSkill, 'multi-b.md'), '---\nname: Skill multi teste B\ndescription: teste\n---\nInstrução B');
  } else await fs.writeFile(path.join(fixtureBin, 'gh'), [
    '#!/bin/sh',
    '[ "$1 $2 $3 $4 $5" = "auth status --active --hostname github.com" ] && exit 0',
    '[ "$1 $2 $3" = "repo clone https://github.com/company/private-skills" ] || exit 1',
    'mkdir -p "$4/.agents/skills/multi-b"',
    'printf "%s\\n" "---" "name: Skill multi teste B" "description: teste" "---" "Instrução B" > "$4/.agents/skills/multi-b/SKILL.md"',
  ].join('\n') + '\n', { mode: 0o755 });
  const cli = await fs.readFile(path.join(__dirname, 'fixtures', 'provider-cli.cjs'));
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
  let running;
  let activeConnection;
  async function open() {
    await fs.rm(path.join(profile, 'DevToolsActivePort'), { force: true });
    const logPath = path.join(temporary, 'app.log');
    const log = await fs.open(logPath, 'w');
    const executable = path.join(root, 'release', windows ? 'win-unpacked/Agent Arsenal.exe' : 'linux-unpacked/agent-arsenal');
    const args = ['--no-sandbox', '--disable-gpu', '--inspect=0', '--remote-debugging-port=0', '--user-data-dir=' + profile];
    const env = { ...process.env, CODEX_HOME: path.join(temporary, 'codex-home'), CLAUDE_CONFIG_DIR: path.join(temporary, 'claude-home') };
    const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path') ?? 'PATH';
    env[pathKey] = fixtureBin + path.delimiter + (windows ? env[pathKey] : '/usr/local/bin:/usr/bin:/bin');
    const processHandle = spawn(windows ? executable : 'xvfb-run', windows ? args : ['-a', executable, ...args],
      { cwd: root, env, windowsHide: true, stdio: ['ignore', log.fd, log.fd] });
    await log.close();
    running = processHandle;
    const inspect = await waitFor(async () => (await fs.readFile(logPath, 'utf8')).match(/ws:\/\/127\.0\.0\.1:\d+\/[^\s]+/)?.[0]).catch(async error => {
      throw new Error(error.message + '\n' + (await fs.readFile(logPath, 'utf8')));
    });
    const main = await client(inspect);
    const port = await waitFor(async () => (await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
    const target = await waitFor(async () => (await (await fetch('http://127.0.0.1:' + port + '/json/list')).json()).find(item => item.url.includes('dist/index.html')));
    const app = await client(target.webSocketDebuggerUrl);
    await waitFor(() => app.run('Boolean(document.querySelector(".projects"))'));
    assert.deepEqual(await app.run(`(() => {
      const icon = document.querySelector('.brand-icon');
      return { tag: icon?.tagName, loaded: icon?.complete && icon.naturalWidth === 512, alt: icon?.getAttribute('alt') };
    })()`), { tag: 'IMG', loaded: true, alt: '' });
    activeConnection = { app, main, processHandle };
    return activeConnection;
  }

  async function shutdown({ app, main, processHandle }) {
    const ended = new Promise(resolve => processHandle.once('exit', resolve));
    await main.run("setTimeout(() => process.mainModule.require('electron').app.quit(), 100); true");
    app.close();
    main.close();
    await ended;
    running = undefined;
    activeConnection = undefined;
  }

  try {
    const first = await open();
    const { app, main } = first;
    if (!windows) {
    await app.run('Array.from(document.querySelectorAll("nav button")).find(button => button.textContent.includes("Skills")).click()');
    await app.run(`(() => {
      const input = document.querySelector('#github-skills-repo');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'company/private-skills');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await app.run('document.querySelector(".github-skills-import button").click()');
    await waitFor(() => app.run('document.querySelector(".github-skills-import [role=status]")?.textContent.includes("1 skill importada")'));
    assert(await app.run('Array.from(document.querySelectorAll(".skill-meta")).some(item => item.textContent.includes("company/private-skills"))'));
    await app.run('document.querySelector("nav button").click()');
    }
    const installModelCatalog = connection => connection.run(`(() => {
      const ipc = process.mainModule.require('electron').ipcMain;
      ipc.removeHandler('harness:models');
      ipc.handle('harness:models', (_, project, driver) => driver === 'codex' ? [
        {id:'gpt-6.2-sol',label:'Sol',isDefault:true,efforts:['low','high']},
        {id:'gpt-6-luna',label:'Luna',efforts:['low','medium']},
      ] : [
        {id:'default',label:'Padrão',isDefault:true,efforts:['low','high']},
        {id:'claude-sonnet-test',label:'Sonnet',efforts:['low','high']},
        {id:'claude-haiku-test',label:'Haiku Test',efforts:['low','medium']},
        {id:'haiku',label:'Haiku',efforts:['low']},
      ]);
    })()`);
    await installModelCatalog(main);
    await main.run("process.mainModule.require('electron').dialog.showOpenDialog = async () => ({filePaths: " + JSON.stringify([alpha, beta]) + "}); true");
    await app.run('document.querySelector(".projects summary").click()');
    await app.run('document.querySelector(".projects-menu > button").click()');
    await waitFor(async () => {
      const status = await app.run(`({
        selected: document.querySelector('.projects summary').textContent,
        error: document.querySelector('.alert.error')?.textContent,
      })`);
      if (status.error) throw new Error(status.error);
      return status.selected.includes('Alpha');
    });
    const chooseHarness = (name, connection = app) => connection.run('document.querySelector(".harness-logo.' + name + '").closest("button").click()');
    const fill = (selector, value, event = 'input') => app.run('(() => { const node = document.querySelector(' + JSON.stringify(selector) + '); Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node),"value").set.call(node,' + JSON.stringify(value) + '); node.dispatchEvent(new Event(' + JSON.stringify(event) + ',{bubbles:true})); })()');
    const composer = '.orchestrator-composer textarea';
    const chatKey = (key, code, windowsVirtualKeyCode) => app.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode });
    const projectNotes = 'Notas gerais existentes';
    const localNotes = 'Notas exclusivas da aba Memórias';
    const readProjectNotes = () => app.run(`window.arsenal.readContext(${JSON.stringify(alpha)}, 'geral').then(memory => memory.projectNotes)`);
    await app.run(`window.arsenal.saveMemory(${JSON.stringify(alpha)}, 'geral', 'project', ${JSON.stringify(projectNotes)})`);
    await app.run(`window.arsenal.saveMemory(${JSON.stringify(alpha)}, 'geral', 'context', ${JSON.stringify(localNotes)})`);
    const summaryEditor = '.memory-editor textarea';
    async function prepareSummary(provider, task) {
      const label = (provider === 'claude' ? 'Claude Code' : 'OpenAI Codex') + ' · ' + task;
      await waitFor(() => app.run(`(() => {
        const run = [...document.querySelectorAll('.context-run')].find(run => run.querySelector('strong').textContent.endsWith(${JSON.stringify(label)}));
        const button = [...(run?.querySelectorAll('button') ?? [])].find(button => button.textContent.trim() === 'Preparar resumo para o projeto');
        if (!button || button.disabled) return false;
        run.open = true;
        button.click();
        return true;
      })()`));
    }
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';
    async function pasteImage() {
      await app.run('document.querySelector(".orchestrator-composer textarea").focus()');
      if (windows) {
        await app.run(`(async () => {
          const blob = await (await fetch(${JSON.stringify(png)})).blob();
          const clipboardData = new DataTransfer();
          clipboardData.items.add(new File([blob], 'clipboard.png', { type: 'image/png' }));
          document.activeElement.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }));
        })()`);
      } else {
        await main.run(`(async () => {
          const { clipboard, ClipboardItem } = process.mainModule.require('electron');
          const image = await (await fetch(${JSON.stringify(png)})).blob();
          await clipboard.write([new ClipboardItem({ 'image/png': image })]);
        })()`);
        await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'v', code: 'KeyV', windowsVirtualKeyCode: 86, modifiers: 2 });
        await app.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'v', code: 'KeyV', windowsVirtualKeyCode: 86, modifiers: 2 });
      }
      await waitFor(() => app.run('document.querySelector(".orchestrator-images img")?.naturalWidth === 1'));
    }
    const selectSkills = async () => {
      for (const name of ['Skill multi teste B', 'Skill multi teste A']) {
        await app.run('Array.from(document.querySelectorAll(".session-skills-list label")).find(label => label.textContent.includes(' + JSON.stringify(name) + ')).querySelector("input").click()');
      }
      assert.equal(await app.run('Array.from(document.querySelectorAll(".session-skills-list label")).find(label => label.textContent.includes("Skill multi teste B")).querySelector("small").textContent'), '1');
    };
    try {
    for (const [parent, child] of [['claude','codex'],['codex','claude']]) {
      await app.run('document.querySelector(".switch button").click()');
      await chooseHarness(parent);
      await app.run('document.querySelector(".cli-diagnostics button").click()');
      await waitFor(() => app.run('document.querySelector(".cli-diagnostics [role=status]")?.textContent.includes('
        + JSON.stringify(parent === 'claude' ? 'Autenticado' : 'codex login') + ')'));
      assert(await app.run('document.querySelector(".cli-diagnostics [role=status]").textContent.includes(' + JSON.stringify(parent + ' fixture 1.0') + ')'));
      await selectSkills();
      await fill('#session-task','Iniciar conversa');
      await waitFor(() => app.run('!document.querySelector(".launch .primary")?.disabled'));
      await app.run('document.querySelector(".launch .primary").click()');
      await waitFor(() => app.run('Boolean(document.querySelector(".orchestrator-composer")) && document.querySelectorAll(".agent-root-label button").length === ' + (parent === 'claude' ? 1 : 2)));
      await verifyScrollbars(app, parent, ['.workspace-scroll', '.conversation-scroll', '.terminal-session-navigation .tabs']);
      await verifyTerminalResize(app);
      await waitFor(() => app.run('document.querySelector(".conversation-approval")?.textContent.includes("mkdir test-example")'));
      const activeTab = '.terminal-session-groups .terminal-tab:has([aria-pressed=true])';
      assert(await app.run(`document.querySelector(${JSON.stringify(activeTab)}).textContent.includes("Aguardando permissão")`));
      if (parent === 'codex') {
        await app.run('document.querySelector(".terminal-session-groups .terminal-tab-select").click()');
        assert(await app.run('document.querySelector(".terminal-session-groups [aria-pressed=false]").textContent.includes("Aguardando permissão")'));
        await app.run('document.querySelectorAll(".terminal-session-groups .terminal-tab-select")[1].click()');
        await waitFor(() => app.run('Boolean(document.querySelector(".conversation-approval"))'));
      }
      await app.run('document.querySelectorAll(".conversation-views button")[1].click()');
      await waitFor(() => app.run('Boolean(document.querySelector(".terminal-find"))'));
      await verifyScrollbars(app, parent, ['.terminal:has(.terminal-find) .xterm-viewport']);
      await app.run('document.querySelector(".terminal-find").click()');
      await app.run(`(() => {
        const input = document.querySelector('.terminal-search input');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'iniciar conversa');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      assert(await app.run('document.querySelector(".terminal-search [role=status]").textContent.includes("1 de")'));
      await app.run('document.querySelectorAll(".conversation-views button")[0].click()');
      await fill('.orchestrator-composer textarea', 'Mensagem que será removida');
      await app.run('document.querySelector(".orchestrator-send").click()');
      await waitFor(() => app.run('document.querySelector(".conversation-queue")?.textContent.includes("Mensagem que será removida")'));
      await fill('.orchestrator-composer textarea', 'Meu rascunho');
      await app.run(`document.querySelector(${JSON.stringify(activeTab + ' .terminal-tab-close')}).click()`);
      await waitFor(() => app.run('Boolean(document.querySelector(".terminal-hidden button"))'));
      if (parent === 'codex') {
        await app.run('document.querySelector(".terminal-session-groups .terminal-tab-select").click()');
        assert.equal(await app.run('document.querySelector(".orchestrator-composer textarea").value'), '');
      }
      await app.run('document.querySelector(".terminal-hidden button").click()');
      await waitFor(() => app.run('document.querySelector(".conversation-approval")?.textContent.includes("mkdir test-example")'));
      assert.equal(await app.run('document.querySelector(".orchestrator-composer textarea").value'), 'Meu rascunho');
      await app.run('document.querySelector(".terminal-actions button").click()');
      assert(await app.run('document.querySelector(".terminal-confirm")?.textContent.includes("aguardando execução")'));
      await app.run('document.querySelector(".terminal-confirm button").click()');
      await app.run('document.querySelector(".conversation-queue button").click()');
      await waitFor(() => app.run('!document.querySelector(".conversation-queue")'));
      assert.equal(await app.run('document.querySelector(".conversation-history").textContent.includes("Initial response from ' + parent + '")'), false);
      const decision = parent === 'claude' ? 'Permitir uma vez' : 'Negar';
      await app.run('Array.from(document.querySelectorAll(".conversation-approval button")).find(button => button.textContent === ' + JSON.stringify(decision) + ').click()');
      await waitFor(() => app.run('!document.querySelector(".conversation-approval")'));
      const buttonLayout = await app.run(`(() => {
        const button = document.querySelector('.terminal-delegate');
        const icon = button.querySelector('svg').getBoundingClientRect();
        const label = button.querySelector('span').getBoundingClientRect();
        const tab = document.querySelector('.terminal-session-groups').getBoundingClientRect();
        const box = button.getBoundingClientRect();
        return { inline: getComputedStyle(button).display === 'flex', aligned: Math.abs((icon.top + icon.bottom) / 2 - (label.top + label.bottom) / 2) < 2, singleLine: label.height < 20, sameRow: box.top < tab.bottom && box.bottom > tab.top, visible: box.width > 0 && box.right <= document.documentElement.clientWidth };
      })()`);
      assert.deepEqual(buttonLayout, { inline: true, aligned: true, singleLine: true, sameRow: true, visible: true });
      if (parent === 'claude') {
        await fill('.orchestrator-composer textarea','/subagente Revisar a tarefa');
        await app.run('document.querySelector(".orchestrator-composer button[type=submit]").click()');
      } else {
        await app.run('document.querySelector(".terminal-delegate").click()');
      }
      await waitFor(() => app.run('Boolean(document.querySelector("[role=dialog] .launch"))'));
      if (parent === 'claude') assert.equal(await app.run('document.querySelector("#session-task").value'), 'Revisar a tarefa');
      await chooseHarness(child);
      await selectSkills();
      await fill('#session-task','Revisar a tarefa');
      await waitFor(() => app.run('!document.querySelector(".launch .primary")?.disabled'));
      await app.run('document.querySelector(".launch .primary").click()');
      await waitFor(() => app.run('Array.from(document.querySelectorAll(".agent-children .agent-status")).filter(item => item.textContent === "Repasse respondido").length === ' + (parent === 'claude' ? 1 : 2)));
      await app.run('Array.from(document.querySelectorAll(".agent-root .agent-open")).at(-1).click()');
      await waitFor(() => app.run('document.querySelector(".conversation-history")?.textContent.includes(' + JSON.stringify('Review delivered by '+parent) + ')'));
      await fill('.orchestrator-composer textarea', '');
      await pasteImage();
      assert(await app.run('!document.querySelector(".orchestrator-send").disabled'));
      await app.run('document.querySelector(".orchestrator-image button").click()');
      await waitFor(() => app.run('!document.querySelector(".orchestrator-images") && document.querySelector(".orchestrator-send").disabled'));
      await pasteImage();
      await fill('.orchestrator-composer textarea','Mensagem manual');
      await app.run('document.querySelector(".orchestrator-composer button[type=submit]").click()');
      await waitFor(() => app.run('document.querySelector(".conversation-history")?.textContent.includes(' + JSON.stringify('Manual reply from '+parent) + ')'));
      assert(await app.run('!document.querySelector(".orchestrator-images") && document.querySelector(".conversation-images img")?.naturalWidth === 1'));
      await prepareSummary(parent, 'Iniciar conversa');
      const draft = projectNotes + '\n\nManual reply from ' + parent;
      await waitFor(() => app.run(`document.querySelector(${JSON.stringify(summaryEditor)})?.value === ${JSON.stringify(draft)}`));
      assert.equal(await readProjectNotes(), projectNotes);
      await app.run('document.querySelector(".memory-editor button[type=button]").click()');
      assert.equal(await readProjectNotes(), projectNotes);
      await prepareSummary(child, 'Revisar a tarefa');
      const workerDraft = projectNotes + '\n\nReview result from ' + child;
      await waitFor(() => app.run(`document.querySelector(${JSON.stringify(summaryEditor)})?.value === ${JSON.stringify(workerDraft)}`));
      if (parent === 'codex') {
        await app.run('document.querySelector(".memory-editor button").click()');
        await waitFor(async () => (await readProjectNotes()) === workerDraft);
      } else {
        await app.run('document.querySelector(".memory-editor button[type=button]").click()');
      }
      const review = 'Review delivered by ' + parent;
      await app.run('Array.from(document.querySelectorAll(".conversation-message.assistant")).find(item => item.textContent.includes('
        + JSON.stringify(review) + ')).querySelector("button").click()');
      await waitFor(() => app.run('document.querySelector(".session-handoff-editor textarea")?.value.includes(' + JSON.stringify(review) + ')'));
      const handoff = 'Repasse salvo pelo app em ' + parent;
      await fill('.session-handoff-editor textarea', handoff);
      await app.run('document.querySelector(".session-handoff-editor button").click()');
      await waitFor(() => app.run('!document.querySelector(".session-handoff-editor")'));
      await app.run('Array.from(document.querySelectorAll(".terminal-actions button")).find(button => button.textContent === "Editar repasse").click()');
      await waitFor(() => app.run('document.querySelector(".session-handoff-editor textarea")?.value === ' + JSON.stringify(handoff)));
      await app.run('document.querySelector(".session-handoff-editor button[type=button]").click()');
      const previousModel = parent === 'codex' ? 'gpt-6.2-sol' : 'claude-sonnet-test';
      const newModel = parent === 'codex' ? 'gpt-6-luna' : 'claude-haiku-test';
      const modelLabel = '[aria-label="Modelo atual"]';
      assert(await app.run(`document.querySelector('${modelLabel}').textContent.startsWith('${previousModel}')`));
      await app.run('document.querySelector(".conversation-model-status button").click()');
      const modelSelect = '.conversation-model .model-inputs label:first-child select';
      const effortSelect = '.conversation-model .model-inputs > label select';
      const catalog = parent === 'codex' ? [previousModel, newModel] : [previousModel, newModel, 'haiku'];
      const expectedOptions = ['', ...catalog, ':manual'];
      const modelOptions = () => app.run(`Array.from(document.querySelector(${JSON.stringify(modelSelect)}).options, option => option.value)`);
      const selectedModel = () => app.run(`document.querySelector(${JSON.stringify(modelSelect)}).value`);
      await waitFor(async () => (await modelOptions()).length === expectedOptions.length);
      assert.deepEqual(await modelOptions(), expectedOptions, `Catálogo completo de ${parent} com um modelo ativo`);
      assert.equal(await selectedModel(), '', 'A sessão começa com o padrão do provedor');
      const modelLayout = await app.run(`(() => {
        const panel = document.querySelector('.conversation-model .model-fields');
        const toolbar = panel.closest('.conversation-toolbar');
        const bounds = element => element.getBoundingClientRect();
        const model = panel.querySelector(${JSON.stringify(modelSelect)});
        const effort = panel.querySelector(${JSON.stringify(effortSelect)});
        const actions = bounds(panel.querySelector('.model-toolbar'));
        return {
          sharedSelectStyle: model.classList.contains('session-skill') && effort.classList.contains('session-skill'),
          controlsAligned: bounds(model).top === bounds(effort).top && bounds(model).height === bounds(effort).height,
          actionsSpaced: actions.top - Math.max(bounds(model).bottom, bounds(effort).bottom) >= 10,
          panelAboveToolbar: bounds(toolbar).top - bounds(panel).bottom >= 6,
        };
      })()`);
      assert.deepEqual(modelLayout, {
        sharedSelectStyle: true, controlsAligned: true, actionsSpaced: true, panelAboveToolbar: true,
      }, `Layout do seletor de modelo e esforço (${parent})`);
      await fill(modelSelect, ':manual', 'change');
      await fill('.conversation-model input', 'unavailable-model');
      await app.run('document.querySelector(".conversation-model .model-toolbar button").click()');
      await waitFor(() => app.run('Boolean(document.querySelector(".conversation-model [role=alert]"))'));
      assert(await app.run(`document.querySelector('${modelLabel}').textContent.startsWith('${previousModel}')`));
      await fill(modelSelect, newModel, 'change');
      assert.deepEqual(await app.run(`Array.from(document.querySelector(${JSON.stringify(effortSelect)}).options, option => option.value)`), ['', 'low', 'medium']);
      await fill(effortSelect, 'low', 'change');
      await app.run('document.querySelector(".conversation-model .model-toolbar button").click()');
      await waitFor(() => app.run(`document.querySelector('${modelLabel}').textContent === '${newModel} · esforço low'`));
      await app.run('document.querySelector(".conversation-model-status button").click()');
      assert.equal(await selectedModel(), newModel);
      assert.deepEqual(await modelOptions(), expectedOptions, `Catálogo completo de ${parent} com um modelo selecionado`);
      await fill(effortSelect, 'medium', 'change');
      await app.run('document.querySelector(".conversation-model .model-toolbar button").click()');
      await waitFor(() => app.run(`document.querySelector('${modelLabel}').textContent === '${newModel} · esforço medium'`));
      await fill('.orchestrator-composer textarea', 'Continuar após a troca');
      await app.run('document.querySelector(".orchestrator-composer button[type=submit]").click()');
      await waitFor(() => app.run(`document.querySelector('.conversation-history').textContent.includes('Continued with ${newModel}')`));
      await fill(composer, '/sta');
      await app.run(`document.querySelector(${JSON.stringify(composer)}).focus()`);
      assert(await app.run('document.querySelector(".orchestrator-commands [aria-selected=true]").textContent.includes("/status")'));
      await chatKey('Enter', 'Enter', 13);
      await waitFor(() => app.run(`Boolean(document.querySelector('[aria-label="Estado da sessão"]'))`));
      await app.run('document.querySelector(".conversation-panel button").click()');
      await app.run(`document.querySelector(${JSON.stringify(composer)}).focus()`);
      await chatKey('ArrowUp', 'ArrowUp', 38);
      assert.equal(await app.run(`document.querySelector(${JSON.stringify(composer)}).value`), 'Continuar após a troca');
      await chatKey('ArrowDown', 'ArrowDown', 40);
      assert.equal(await app.run(`document.querySelector(${JSON.stringify(composer)}).value`), '');
      await fill(composer, 'chat-interaction');
      await chatKey('Enter', 'Enter', 13);
      await waitFor(() => app.run('document.querySelector(".streaming")?.textContent.includes("Resposta em partes") && Boolean(document.querySelector(".conversation-question"))'));
      assert(await app.run('document.querySelector(".conversation-status").textContent.includes("exemplo.txt")'));
      await pasteImage();
      await fill(composer, 'Rascunho com imagem');
      await chatKey('Enter', 'Enter', 13);
      await waitFor(() => app.run('document.querySelector(".conversation-queue")?.textContent.includes("Rascunho com imagem")'));
      await app.run('document.querySelector(".conversation-queue").open = true; document.querySelectorAll(".conversation-queue button")[1].click()');
      await waitFor(() => app.run(`document.querySelector(${JSON.stringify(composer)}).value === 'Rascunho com imagem' && document.querySelector('.orchestrator-images img')?.naturalWidth === 1`));
      await app.run('document.querySelector(".conversation-question input[value=Detalhado]").click(); document.querySelector(".conversation-question button[type=submit]").click()');
      await waitFor(() => app.run('!document.querySelector(".streaming") && !document.querySelector(".conversation-question") && Array.from(document.querySelectorAll(".conversation-message.assistant")).filter(item => item.textContent.includes("Resposta em partes")).length === 1'));
      assert(await app.run('document.querySelector(".conversation-tools").closest(".conversation-history").textContent.includes("+depois")'));
      await app.run('document.querySelector(".orchestrator-image button").click()');
      await fill(composer, 'chat-interaction');
      await chatKey('Enter', 'Enter', 13);
      await waitFor(() => app.run('Boolean(document.querySelector(".conversation-question"))'));
      await fill(composer, 'Preservar ao interromper');
      await chatKey('Escape', 'Escape', 27);
      await waitFor(() => app.run('!document.querySelector(".conversation-question") && document.querySelector(".conversation-history").textContent.includes("Execução interrompida")'));
      assert.equal(await app.run(`document.querySelector(${JSON.stringify(composer)}).value`), 'Preservar ao interromper');
      await fill(composer, '');
    }
    } catch (error) {
      console.log(await app.run('Array.from(document.querySelectorAll(".terminal")).map(node => [node.style.display, node.querySelector(".xterm-rows")?.textContent])'));
      console.log(await fs.readFile(path.join(fixtureBin,"events.log"),"utf8"));
      await shutdown(first);
      throw error;
    }
    const events = (await fs.readFile(path.join(fixtureBin,'events.log'),'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(events.filter(event => event.value === 'instructions-missing').length, 0);
    for (const parent of ['claude','codex']) {
      assert.equal(events.filter(event => event.name === parent && event.value === 'multi-skills-orchestrator').length, 1);
      assert.equal(events.filter(event => event.name === parent && event.value === 'multi-skills-worker').length, 1);
      assert.equal(events.filter(event => event.name === parent && event.value === 'instructions-present').length, 3);
      assert.equal(events.filter(event => event.name === parent && event.value === 'approval-answered').length, 1);
      const delivered = events.findIndex(event => event.name === parent && event.value === 'handoff');
      const finished = events.findIndex(event => event.name === parent && event.value === 'initial-done');
      assert.ok(finished >= 0 && delivered > finished);
      assert.equal(events.filter(event => event.name === parent && event.value === 'handoff').length, 1);
      const sent = events.find(event => event.name === parent && event.value.images)?.value;
      assert.ok(sent?.prompt.includes('Mensagem manual'));
      assert.equal(sent.images.length, 1);
      const transfers = events.filter(event => event.name === parent && event.value.transfer).map(event => event.value);
      assert.equal(transfers.length, 2);
      const transfer = transfers[1];
      assert.equal(transfer.resumed, false);
      assert.equal(transfer.effort, 'low');
      assert.equal(transfer.images.length, 1);
      for (const text of ['Iniciar conversa', 'Initial response from ' + parent, 'Mensagem manual', 'Manual reply from ' + parent,
        'Review result from ' + (parent === 'claude' ? 'codex' : 'claude'), 'PROJECT_RULE_MARKER']) {
        assert.ok(transfer.prompt.includes(text), text);
      }
      assert(transfer.prompt.includes('Repasse salvo pelo app em ' + parent));
      assert(!transfer.prompt.includes(localNotes));
      const continuation = events.find(event => event.name === parent && event.value.continuation)?.value;
      assert.equal(continuation?.threadId, transfer.threadId);
      assert.equal(continuation?.resumed, true);
      assert.equal(continuation?.effort, 'medium');
      assert(continuation.prompt.includes('Memória desta sessão:\nRepasse salvo pelo app em ' + parent));
      const url = parent === 'codex' ? sent.images[0].url
        : `data:${sent.images[0].source.media_type};base64,${sent.images[0].source.data}`;
      await waitFor(async () => {
        const memory = path.join(profile, 'context-memory');
        const projects = await fs.readdir(memory);
        for (const project of projects) {
          const directory = path.join(memory, project, 'contexts', 'geral', 'sessions');
          for (const file of (await fs.readdir(directory)).filter(file => file.endsWith('.chat.json'))) {
            const chat = JSON.parse(await fs.readFile(path.join(directory, file), 'utf8'));
            if (chat.some(entry => entry.text === 'Manual reply from ' + parent)) {
              const recordFile = file.replace(/\.chat\.json$/, '.json');
              const record = JSON.parse(await fs.readFile(path.join(directory, recordFile), 'utf8'));
              assert.equal(record.model, transfer.model);
              assert.equal(record.effort, 'medium');
              assert.equal(record.nativeId, transfer.threadId);
              return chat.some(entry => entry.kind === 'user' && entry.text === 'Mensagem manual' && entry.images?.[0] === url);
            }
          }
        }
      });
    }
    console.log('Claude e Codex: colagem, prévia, remoção, envio e persistência das imagens verificados.');
    console.log('Claude e Codex: modelo ativo, transferência de contexto, recuperação de falha e persistência da troca verificados.');
    await app.run('document.querySelector(".switch button").click()');
    await waitFor(() => app.run('Boolean(document.querySelector(".orchestrator-mode input"))'));
    await app.run('document.querySelector(".orchestrator-mode input").click()');
    await app.run('document.querySelector(".terminal-session-groups").style.maxWidth = "125px"');
    for (const provider of ['claude', 'codex']) {
      await chooseHarness(provider);
      await waitFor(() => app.run('!document.querySelector(".launch .primary")?.disabled'));
      await app.run('document.querySelector(".launch .primary").click()');
      await waitFor(() => app.run('Array.from(document.querySelectorAll(".terminal-actions button")).some(button => button.textContent.includes("Abrir no modo integrado"))'));
      await waitFor(() => app.run(`(() => {
        const pane = document.querySelector('.terminal-output-pane[style*="flex"]');
        const viewport = pane?.querySelector('.xterm-viewport');
        return viewport?.scrollTop > 0 && pane.querySelector('.xterm-rows')?.textContent.includes(${JSON.stringify('Fim da saída de ' + provider)});
      })()`));
      await prepareSummary(provider, 'Sessão interativa');
      assert(await app.run('Array.from(document.querySelectorAll(".context-run [role=status]")).some(status => status.textContent.includes("ainda não tem conteúdo para o resumo"))'));
      assert.equal(await app.run(`Boolean(document.querySelector(${JSON.stringify(summaryEditor)}))`), false);
      assert(await app.run(`(() => {
        const row = document.querySelector('.terminal-session-groups');
        const tab = row.querySelector('.terminal-tab.active');
        return row.scrollLeft > 0 && Math.abs(tab.getBoundingClientRect().left - row.getBoundingClientRect().left) < 2;
      })()`));
      assert.equal(await app.run('document.querySelector(".terminal-jump")'), null);
      const terminalPoint = await app.run(`(() => {
        const rect = document.querySelector('.terminal-output-pane[style*=flex] .terminal-screen').getBoundingClientRect();
        return { x: Math.floor(rect.left + rect.width / 2), y: Math.floor(rect.top + rect.height / 2) };
      })()`);
      await app.send('Input.dispatchMouseEvent', { type: 'mouseWheel', deltaX: 0, deltaY: -1200, ...terminalPoint });
      await waitFor(() => app.run('document.querySelector(".terminal-jump")?.textContent.includes("Ir para o fim")'));
      assert(await app.run('parseFloat(getComputedStyle(document.querySelector(".terminal-jump")).animationDuration) > .1'));
      await app.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
      await waitFor(() => app.run('parseFloat(getComputedStyle(document.querySelector(".terminal-jump")).animationDuration) < .001'));
      await app.run('document.querySelector(".terminal-jump").click()');
      await waitFor(() => app.run(`(() => {
        const pane = document.querySelector('.terminal-output-pane[style="display: flex;"]');
        const viewport = pane.querySelector('.xterm-viewport');
        return !pane.querySelector('.terminal-jump') && viewport.scrollTop > 0 &&
          pane.querySelector('.xterm-rows').textContent.includes(${JSON.stringify('Fim da saída de ' + provider)}) &&
          pane.contains(document.activeElement);
      })()`));
      await app.send('Emulation.setEmulatedMedia', { features: [] });
      await app.run('Array.from(document.querySelectorAll(".terminal-actions button")).find(button => button.textContent.includes("Abrir no modo integrado")).click()');
      assert(await app.run('document.querySelector(".terminal-confirm").textContent.includes('
        + JSON.stringify(provider === 'claude' ? 'tentará continuar a conversa original' : 'buscará a conversa original') + ')'));
      await app.run('document.querySelectorAll(".terminal-confirm button")[1].click()');
      await waitFor(() => app.run('document.querySelector(".conversation-history")?.textContent.includes('
        + JSON.stringify(provider === 'claude' ? 'conversa retomada' : 'nova conversa com a memória') + ')'));
    }
    console.log('Claude e Codex: rascunho da memória do projeto, cancelamento, salvamento e sessão sem conteúdo verificados.');
    async function approvalsIn(client, remember) {
      await client.run('document.querySelector(".switch button").click()');
      await client.run('document.querySelector(".orchestrator-mode input:not(:checked)")?.click()');
      for (const provider of ['claude', 'codex']) {
        const command = 'echo saved-by-' + provider;
        await client.run(`(() => {
          Array.from(document.querySelectorAll('.harness'))
            .find(button => button.textContent.toLowerCase().includes(${JSON.stringify(provider)})).click();
          const task = document.querySelector('#session-task');
          Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')
            .set.call(task, ${JSON.stringify('approval-test ' + JSON.stringify({ command }))});
          task.dispatchEvent(new Event('input', { bubbles: true }));
        })()`);
        await waitFor(() => client.run('!document.querySelector(".launch .primary")?.disabled'));
        await client.run('document.querySelector(".launch .primary").click()');
        if (remember) {
          await waitFor(() => client.run('document.querySelector(".conversation-approval")?.textContent.includes(' + JSON.stringify(command) + ')'));
          await client.run('Array.from(document.querySelectorAll(".conversation-approval button")).find(button => button.textContent === "Permitir e lembrar").click()');
        }
        const expected = remember ? 'permitido e salvo' : 'aprovado automaticamente';
        await waitFor(() => client.run(`(() => {
          const history = document.querySelector('.conversation-history')?.textContent;
          return history?.includes(${JSON.stringify(expected)}) && history.includes(${JSON.stringify(command)})
            && history.includes('Permission granted') && !document.querySelector('.conversation-approval');
        })()`));
      }
    }
    await approvalsIn(app, true);
    const removedSessions = [];
    const readAgentMemory = (connection = app) => connection.run(`window.arsenal.readContext(${JSON.stringify(alpha)}, 'geral')`);
    for (const provider of ['claude', 'codex']) {
      for (const hidden of [false, true]) {
        const task = `Excluir ${provider} ${hidden ? 'oculto' : 'pela árvore'}`;
        await chooseHarness(provider);
        await fill('#session-task', task);
        await waitFor(() => app.run('!document.querySelector(".launch .primary")?.disabled'));
        await app.run('document.querySelector(".launch .primary").click()');
        const memory = await waitFor(async () => {
          const context = await readAgentMemory();
          return context.agents.some(agent => agent.task === task) && context;
        });
        const { id } = memory.agents.find(agent => agent.task === task);
        const archiveFiles = [
          ...['.json', '.log', '.chat.json'].map(extension => path.join(memory.location, 'sessions', id + extension)),
          path.join(memory.location, 'handoffs', id + '.md'),
        ];
        await app.run(`window.arsenal.saveHandoff(${JSON.stringify(alpha)}, 'geral', ${JSON.stringify(id)}, 'Repasse a excluir')`);
        await waitFor(async () => {
          await Promise.all(archiveFiles.map(file => fs.access(file)));
          return true;
        });
        await waitFor(() => app.run('Boolean(document.querySelector(".conversation-approval"))'));
        let child;
        if (!hidden) {
          child = await app.run(`window.arsenal.launch(${JSON.stringify({
            project: alpha, contextId: 'geral', driver: provider, mode: 'background-subagent', parentId: id,
            prompt: `Subagente preservado ${provider}`,
          })})`);
          await waitFor(async () => (await readAgentMemory()).agents.some(agent => agent.id === child.id && agent.exitCode === 0));
        }
        if (hidden) {
          await app.run('Array.from(document.querySelectorAll(".terminal-actions button")).find(button => button.textContent.trim() === "Encerrar").click()');
          await app.run('document.querySelector(".terminal-confirm button:last-child").click()');
          await waitFor(() => app.run(`window.arsenal.snapshot().then(state => state.hiddenTerminals.includes(${JSON.stringify(id)}))`));
          await app.run('document.querySelector(".terminal-hidden").open = true');
        }
        const selector = `${hidden ? '.terminal-hidden' : '.agent-tree'} .session-delete[aria-label$="${task}"]`;
        const clickDelete = () => app.run(`document.querySelector(${JSON.stringify(selector)}).click()`);
        await waitFor(() => app.run(`Boolean(document.querySelector(${JSON.stringify(selector)}))`));
        await clickDelete();
        await app.run('document.querySelector(".session-delete-dialog button").click()');
        assert((await readAgentMemory()).agents.some(agent => agent.id === id));
        await clickDelete();
        assert.equal(await app.run('document.querySelector(".session-delete-dialog").textContent.includes("será encerrada")'), !hidden);
        await app.run('document.querySelector(".session-delete-confirm").click()');
        await waitFor(() => app.run('!document.querySelector(".session-delete-dialog")'));
        assert(!(await readAgentMemory()).agents.some(agent => agent.id === id));
        for (const file of archiveFiles) await assert.rejects(fs.access(file), { code: 'ENOENT' });
        const persisted = JSON.parse(await fs.readFile(path.join(profile, 'projects.json'), 'utf8')).projects.find(item => item.directory === alpha);
        assert.notEqual(persisted.agentId, id);
        assert(!persisted.hiddenTerminals?.includes(id));
        removedSessions.push({ id, task });
        if (child) {
          assert((await readAgentMemory()).agents.some(agent => agent.id === child.id && agent.parentId === id));
          const childSelector = `.agent-children .session-delete[aria-label$="${child.task}"]`;
          await app.run(`document.querySelector(${JSON.stringify(childSelector)}).click()`);
          await app.run('document.querySelector(".session-delete-confirm").click()');
          await waitFor(() => app.run('!document.querySelector(".session-delete-dialog")'));
          assert(!(await readAgentMemory()).agents.some(agent => agent.id === child.id));
          removedSessions.push(child);
        }
      }
    }
    const presets = [
      { driver: 'claude', model: 'claude-sonnet-test', effort: 'high' },
      { driver: 'codex', model: 'gpt-6-luna', effort: 'medium' },
    ];
    function expectPreset(connection, { driver, model, effort }) {
      return waitFor(() => connection.run(`Boolean(document.querySelector('.harness.chosen .harness-logo.${driver}'))
        && document.querySelector('#session-model')?.value === ${JSON.stringify(model)}
        && document.querySelector('#session-effort')?.value === ${JSON.stringify(effort)}`));
    }
    for (const preset of presets) {
      await chooseHarness(preset.driver);
      await waitFor(() => app.run(`Boolean(document.querySelector('#session-model option[value="${preset.model}"]'))`));
      await fill('#session-model', preset.model, 'change');
      await fill('#session-effort', preset.effort, 'change');
      await expectPreset(app, preset);
    }
    for (const preset of presets) {
      await chooseHarness(preset.driver);
      await expectPreset(app, preset);
    }
    await app.run('document.querySelectorAll(".switch button")[1].click()');
    await fill('#session-task', 'Liste os arquivos do README');
    await expectPreset(app, presets[1]);
    assert.equal(await app.run('document.querySelector(".model-toolbar input").checked'), false);
    await app.run('localStorage.setItem("arsenal-terminal-layout", JSON.stringify({ placement: "overlay", height: 310 }))');
    await shutdown(first);
    const restarted = await open();
    assert.equal((await terminalSplit(restarted.app)).terminalHeight, 310);
    await installModelCatalog(restarted.main);
    const afterRestart = await readAgentMemory(restarted.app);
    for (const { id, task } of removedSessions) {
      assert(!afterRestart.agents.some(agent => agent.id === id));
      assert(!await restarted.app.run(`document.body.textContent.includes(${JSON.stringify(task)})`));
    }
    console.log('Claude e Codex: exclusão permanente de sessões ativas e arquivadas, cancelamento e persistência após reiniciar.');
    await waitFor(() => restarted.app.run('Array.from(document.querySelectorAll(".project-choice strong")).some(label => label.textContent === "Beta")'));
    await restarted.app.run('document.querySelector(".projects summary").click()');
    await restarted.app.run('Array.from(document.querySelectorAll(".project-choice")).find(button => button.querySelector("strong").textContent === "Beta").click()');
    await waitFor(() => restarted.app.run('document.querySelector(".projects summary").textContent.includes("Beta")'));
    await expectPreset(restarted.app, presets[1]);
    for (const preset of [...presets].reverse()) {
      await chooseHarness(preset.driver, restarted.app);
      await expectPreset(restarted.app, preset);
      await restarted.app.run(`(() => {
        const task = document.querySelector('#session-task');
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')
          .set.call(task, 'Verificar padrões da nova sessão');
        task.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await waitFor(() => restarted.app.run('!document.querySelector(".launch .primary")?.disabled'));
      await restarted.app.run('document.querySelector(".launch .primary").click()');
      await waitFor(() => restarted.app.run(`document.querySelector('.conversation-history')?.textContent.includes(
        ${JSON.stringify(`Launch defaults: ${preset.driver} ${preset.model} ${preset.effort}`)})`));
    }
    await approvalsIn(restarted.app, false);
    await shutdown(restarted);
    console.log('Claude e Codex: aprovação global após reiniciar o app e trocar de projeto, além dos fluxos de fila, repasse e migração.');
  } finally {
    try {
      if (activeConnection && running?.exitCode === null) await shutdown(activeConnection);
      else running?.kill();
    } finally {
      await fs.rm(temporary, { recursive: true, force: true, maxRetries: 5 });
    }
  }
})().then(() => process.exit(0)).catch(error => { console.error(error); process.exit(1); });
