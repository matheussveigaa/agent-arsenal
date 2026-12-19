const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { windows, root, pause, waitFor, client } = require('./helpers.cjs');

async function verifySessionTitle(app, row, provider, title, active = true) {
  const name = provider === 'claude' ? 'Claude Code' : 'OpenAI Codex';
  await waitFor(() => app.run(`Array.from(document.querySelectorAll(${JSON.stringify(row + ' .terminal-tab-select')}))
    .some(button => (!${active} || button.getAttribute('aria-pressed') === 'true')
      && button.querySelector('.terminal-session-task')?.textContent === ${JSON.stringify(title)}
      && button.querySelector(${JSON.stringify('.session-provider-icon.' + provider)})?.getAttribute('aria-label') === ${JSON.stringify(name)}
      && !button.textContent.includes(${JSON.stringify(name)}))`));
}

async function verifyCancelDialog(app, trigger, title) {
  await app.run(`(() => {
    const button = document.querySelector(${JSON.stringify(trigger)});
    button.focus();
    button.click();
  })()`);
  assert.deepEqual(await app.run(`(() => {
    const dialog = document.querySelector('dialog[open]');
    return {
      title: document.getElementById(dialog.getAttribute('aria-labelledby')).textContent,
      description: Boolean(document.getElementById(dialog.getAttribute('aria-describedby')).textContent.trim()),
      focus: document.activeElement.textContent,
      modal: dialog.matches(':modal'),
      destructive: Boolean(dialog.querySelector('.ui-danger')),
    };
  })()`), { title, description: true, focus: 'Cancelar', modal: true, destructive: true });
  await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await app.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await waitFor(() => app.run(`!document.querySelector('dialog[open]') && document.activeElement.matches(${JSON.stringify(trigger)})`));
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

async function verifyChatSkillScroll(app, provider) {
  const selector = '.chat-skills-list';
  const list = `document.querySelector('${selector}')`;
  const layout = await app.run(`(() => {
    const list = ${list};
    const { left, top, width } = list.getBoundingClientRect();
    return {
      x: Math.round(left + width / 2),
      y: Math.round(top + 12),
      rowHeight: list.querySelector('label').offsetHeight,
      visibleHeight: list.clientHeight,
      contentHeight: list.scrollHeight,
      outerOverflow: getComputedStyle(list.closest('fieldset')).overflowY,
    };
  })()`);
  assert(layout.rowHeight <= 26, `${provider}: linhas compactas`);
  assert(layout.visibleHeight >= layout.rowHeight * 5, `${provider}: cinco linhas visíveis`);
  assert(layout.contentHeight > layout.visibleHeight, `${provider}: lista com rolagem`);
  assert.equal(layout.outerOverflow, 'visible');
  await verifyScrollbars(app, provider, [selector]);
  await app.send('Input.dispatchMouseEvent', {
    type: 'mouseWheel', x: layout.x, y: layout.y, deltaX: 0, deltaY: 72,
  });
  await waitFor(() => app.run(`${list}.scrollTop > 0`));
  await app.run(`${list}.focus()`);
  await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'End', code: 'End', windowsVirtualKeyCode: 35 });
  await app.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'End', code: 'End', windowsVirtualKeyCode: 35 });
  await waitFor(() => app.run(`${list}.scrollTop + ${list}.clientHeight >= ${list}.scrollHeight - 1`));
  assert(await app.run(`(() => {
    const list = ${list};
    const checkbox = [...list.querySelectorAll('input')].at(-1);
    return checkbox.getBoundingClientRect().bottom <= list.getBoundingClientRect().bottom;
  })()`), `${provider}: último item acessível`);
}

async function verifyConversationLinks(app, main, project, provider) {
  await main.run(`(() => {
    const { shell } = process.mainModule.require('electron');
    globalThis.testChatLinkCalls = [];
    const originals = {};
    for (const method of ['openExternal', 'openPath', 'showItemInFolder']) {
      originals[method] = shell[method];
      shell[method] = target => { testChatLinkCalls.push([method, target]); return ''; };
    }
    globalThis.restoreTestChatLinkShell = () => Object.assign(shell, originals);
  })()`);
  const link = label => `Array.from(document.querySelectorAll('.conversation-message.assistant .conversation-markdown a'))
    .find(item => item.textContent === ${JSON.stringify(label)})`;
  const web = 'https://example.com/arsenal?provider=' + provider + '#chat';
  await waitFor(() => app.run(`Boolean(${link(web)})`));
  const initialUrl = await app.run('location.href');
  for (const label of [web, 'Pasta local']) {
    assert(await app.run(`Boolean(${link(label)})`), `${provider}: ${label}`);
    await app.run(`${link(label)}.click()`);
  }
  const calls = await waitFor(async () => {
    const calls = await main.run('testChatLinkCalls');
    return calls.length >= 2 && calls;
  });
  assert.deepEqual(calls.sort(), [
    ['openExternal', web],
    ['openPath', path.join(project, 'pasta do projeto')],
  ].sort());

  for (const label of ['Arquivo absoluto', 'Arquivo relativo']) {
    await app.run(`Array.from(document.querySelectorAll('nav button')).find(b => b.textContent.includes('Central de agentes'))?.click()`);
    await waitFor(() => app.run(`!document.querySelector('.code-workbench')`));
    assert(await app.run(`Boolean(${link(label)})`), `${provider}: ${label}`);
    await app.run(`${link(label)}.click()`);
    await waitFor(() => app.run(`document.querySelector('.code-workbench .code-tab.active')?.getAttribute('title') === 'AGENTS.md'`));
  }

  // Test mentioning a file in the composer input opens it in the embedded CodeViewer
  await app.run(`Array.from(document.querySelectorAll('nav button')).find(b => b.textContent.includes('Central de agentes'))?.click()`);
  await waitFor(() => app.run(`!document.querySelector('.code-workbench')`));
  await app.run(`(() => {
    const input = document.querySelector('.orchestrator-composer textarea');
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(input, 'Confira @AGENTS.md por favor');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await waitFor(() => app.run(`Array.from(document.querySelectorAll('.orchestrator-file-chip')).some(btn => btn.textContent.includes('AGENTS.md'))`));
  await app.run(`Array.from(document.querySelectorAll('.orchestrator-file-chip')).find(btn => btn.textContent.includes('AGENTS.md')).click()`);
  await waitFor(() => app.run(`document.querySelector('.code-workbench .code-tab.active')?.getAttribute('title') === 'AGENTS.md'`));
  await app.run(`(() => {
    const input = document.querySelector('.orchestrator-composer textarea');
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(input, '');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await app.run(`Array.from(document.querySelectorAll('nav button')).find(b => b.textContent.includes('Central de agentes'))?.click()`);
  await waitFor(() => app.run(`!document.querySelector('.code-workbench')`));

  assert.equal(await app.run(`Boolean(${link('Protocolo não permitido')})`), false);
  await app.run(`${link('Destino ausente')}.click()`);
  await waitFor(() => app.run('Boolean(document.querySelector(".conversation-markdown [role=alert]"))'));
  assert.equal(await app.run('location.href'), initialUrl);
  assert.equal((await main.run('testChatLinkCalls')).length, 2);
  await app.run(`document.querySelector('.orchestrator-composer textarea')?.focus()`);
  await main.run('restoreTestChatLinkShell(); true');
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

async function verifyViewPosition(app, provider, outputSelector = '.terminal:has(.terminal-find)') {
  const measure = () => app.run(`(() => {
    const bar = document.querySelector('.conversation-toolbar').getBoundingClientRect();
    const output = document.querySelector(${JSON.stringify(outputSelector)})?.getBoundingClientRect();
    return { top: bar.top, bottom: bar.bottom, outputAbove: output?.height > 0 && output.bottom <= bar.top };
  })()`);
  const select = mode => app.run(`document.querySelectorAll('.conversation-views button')[${mode}].click()`);
  const conversation = await measure();
  await select(1);
  await waitFor(() => app.run(`document.querySelector('.conversation-views button[aria-pressed=true]').textContent.trim() === 'CLI'`));
  assert.deepEqual(await measure(), { ...conversation, outputAbove: true }, `${provider}: barra na mesma posição no CLI`);
  await select(0);
  await waitFor(() => app.run('Boolean(document.querySelector(".conversation-history"))'));
  assert.deepEqual(await measure(), conversation, `${provider}: barra na mesma posição ao voltar à conversa`);
}

async function verifyChatHistory(app, task) {
  const row = `Array.from(document.querySelectorAll('.agent-open')).find(button => button.textContent.includes(${JSON.stringify(task)}))`;
  await waitFor(() => app.run(`Boolean(${row})`));
  await app.run(`${row}.click()`);
  const contains = phrase => app.run(`document.querySelector('.conversation-history')?.textContent.includes(${JSON.stringify(phrase)})`);
  const button = label => `Array.from(document.querySelectorAll('.conversation-navigation button')).find(item => item.textContent.trim() === ${JSON.stringify(label)})`;
  const click = async label => {
    await waitFor(() => app.run(`Boolean(${button(label)} && !${button(label)}.disabled)`));
    await app.run(`${button(label)}.click()`);
  };
  await waitFor(() => contains('Última entrada do teste de histórico'));
  assert.equal(await contains('Fim da mensagem extensa'), false);
  await click('Mensagens anteriores');
  await waitFor(() => contains('Entrada antiga 100'));
  assert.equal(await contains('Última entrada do teste de histórico'), false);
  await click('Mensagens anteriores');
  await waitFor(() => contains('Fim da mensagem extensa'));
  assert.equal(await app.run(`Boolean(${button('Mensagens anteriores')})`), false);
  await click('Próxima página');
  await waitFor(() => contains('Entrada antiga 100'));
  assert.equal(await contains('Fim da mensagem extensa'), false);
  await click('Voltar à conversa recente');
  await waitFor(() => contains('Última entrada do teste de histórico'));
}

(async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-persistence-'));
  const profile = path.join(temporary, 'profile');
  const alpha = path.join(temporary, 'Alpha');
  const beta = path.join(temporary, 'Beta');
  const fixtureBin = path.join(temporary, 'bin');
  await Promise.all([profile, alpha, beta, fixtureBin].map(folder => fs.mkdir(folder)));
  await fs.copyFile(path.join(__dirname, '..', 'fixtures', 'chat-mcp-client.cjs'), path.join(fixtureBin, 'chat-mcp-client.cjs'));
  await fs.writeFile(path.join(alpha, 'AGENTS.md'), 'PROJECT_RULE_MARKER');
  await fs.mkdir(path.join(alpha, 'pasta do projeto'));
  await fs.mkdir(path.join(alpha, '.arsenal', 'skills'), { recursive: true });
  await fs.writeFile(path.join(alpha, '.arsenal', 'skills', 'multi-a.md'), '---\nname: Skill multi teste A\ndescription: teste\n---\nInstrução A');
  const localSkill = path.join(alpha, '.arsenal', 'skills');
  await Promise.all(Array.from({ length: 10 }, (_, index) => fs.writeFile(
    path.join(localSkill, 'scroll-' + index + '.md'),
    '---\nname: Skill rolagem ' + index + '\ndescription: teste\n---\nInstrução de teste',
  )));
  if (windows) {
    await fs.writeFile(path.join(localSkill, 'multi-b.md'), '---\nname: Skill multi teste B\ndescription: teste\n---\nInstrução B');
  } else await fs.writeFile(path.join(fixtureBin, 'gh'), [
    '#!/bin/sh',
    '[ "$1 $2 $3 $4 $5" = "auth status --active --hostname github.com" ] && exit 0',
    '[ "$1 $2 $3" = "repo clone https://github.com/company/private-skills" ] || exit 1',
    'mkdir -p "$4/.agents/skills/multi-b"',
    'printf "%s\\n" "---" "name: Skill multi teste B" "description: teste" "---" "Instrução B" > "$4/.agents/skills/multi-b/SKILL.md"',
  ].join('\n') + '\n', { mode: 0o755 });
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
    const main = await waitFor(() => client(inspect)).catch(async error => {
      throw new Error(error.message + '\n' + (await fs.readFile(logPath, 'utf8')));
    });
    const port = await waitFor(async () => (await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
    const target = await waitFor(async () => (await (await fetch('http://127.0.0.1:' + port + '/json/list')).json()).find(item => item.url.includes('dist/index.html')));
    const app = await client(target.webSocketDebuggerUrl);
    // Hidden Windows test windows still need to paint the xterm viewport.
    if (windows) await main.run(`process.mainModule.require('electron').BrowserWindow.getAllWindows()
      .forEach(window => window.webContents.setBackgroundThrottling(false)); true`);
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
    const clickPage = label => app.run(`Array.from(document.querySelectorAll('.sidebar nav button'))
      .find(button => button.textContent.replace(/[0-9]+$/, '').trim() === ${JSON.stringify(label)}).click()`);
    for (const [index, label] of ['Central de agentes', 'Código', 'Memórias', 'Especificações', 'Skills', 'Workflows', 'Canvas'].entries()) {
      await clickPage(label);
      assert.deepEqual(await app.run(`Array.from(document.querySelectorAll('.sidebar nav [aria-current="page"]'))
        .map(button => button.textContent.replace(/[0-9]+$/, '').trim())`), [label]);
      if (index < 4) {
        assert.equal(await app.run("document.querySelector('.content .ui-empty h2').textContent"), 'Selecione um projeto');
      }
      if (label === 'Workflows') {
        assert.equal(await app.run("document.querySelector('.workflow-editor .ui-empty h2').textContent"), 'Nenhum workflow salvo');
      }
      if (label === 'Canvas') {
        assert.equal(await app.run("document.querySelector('.canvas-workspace .ui-empty h2').textContent"), 'Selecione um projeto');
      }
    }
    await clickPage('Central de agentes');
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
      ] : driver === 'antigravity' ? [
        {id:'gemini-workflow-test',label:'Gemini Test',isDefault:true,efforts:['low','xhigh']},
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
    const loadedIcon = (connection, selector, width) => waitFor(() => connection.run(`(() => {
      const icon = document.querySelector(${JSON.stringify(selector)});
      if (icon?.complete && icon.naturalWidth === ${width} && icon.getBoundingClientRect().width > 0) return icon.src;
    })()`));
    await loadedIcon(app, '.harness-logo.antigravity img', 180);
    const codexIcon = await loadedIcon(app, '.harness-logo.codex img', 96);
    assert.equal(await app.run("document.querySelector('.harness-logo.claude')?.textContent"), '✳');
    const chooseHarness = (name, connection = app) => connection.run('document.querySelector(".harness-logo.' + name + '").closest("button").click()');
    const fill = (selector, value, event = 'input') => app.run('(() => { const node = document.querySelector(' + JSON.stringify(selector) + '); Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node),"value").set.call(node,' + JSON.stringify(value) + '); node.dispatchEvent(new Event(' + JSON.stringify(event) + ',{bubbles:true})); })()');
    if (process.argv.includes('--ui-consistency-only')) {
      const documents = path.join(alpha, 'openspec', 'changes', 'ui');
      await fs.mkdir(documents, { recursive: true });
      await Promise.all(['design.md', 'proposal.md'].map(name => fs.writeFile(path.join(documents, name), name)));
      const selectorStyle = (parent, active) => app.run(`(() => {
        const button = document.querySelector(${JSON.stringify(parent + ' button[aria-pressed="' + active + '"]')});
        const style = getComputedStyle(button);
        return [style.backgroundColor, style.borderColor, style.borderRadius, style.padding];
      })()`);
      await clickPage('Memórias');
      await waitFor(() => app.run("Boolean(document.querySelector('.specs .ui-selector'))"));
      const pressedStyle = await selectorStyle('.specs .ui-selector', true);
      const unpressedStyle = await selectorStyle('.specs .ui-selector', false);
      assert.notDeepEqual(pressedStyle, unpressedStyle);
      await app.run("document.querySelector('.specs .ui-selector button[aria-pressed=false]').click()");
      assert.equal(await app.run("document.querySelector('.spec pre').textContent"), 'proposal.md');
      await clickPage('Código');
      await waitFor(() => app.run("Boolean(document.querySelector('.memory-content .ui-selector'))"));
      assert.deepEqual(await selectorStyle('.memory-content .ui-selector', true), pressedStyle);
      assert.deepEqual(await selectorStyle('.memory-content .ui-selector', false), unpressedStyle);
      await app.run("document.querySelector('.detailed-memory .memory-content-tabs:not(.ui-selector) button').click()");
      assert.equal(await app.run("document.querySelector('.memory-editor .primary.ui-compact').textContent"), 'Salvar memória');
      await fill('.memory-editor textarea', 'Memória de teste');
      await app.run("document.querySelector('.memory-editor button[type=submit]').click()");
      await waitFor(() => app.run("document.querySelector('.memory-document pre')?.textContent === 'Memória de teste'"));
      await app.run("document.querySelector('.memory-manager summary').click()");
      await verifyCancelDialog(app, '.memory-actions button:first-child', 'Zerar este contexto?');
      await app.run("document.querySelector('.memory-actions button:first-child').click()");
      await app.run("document.querySelector('dialog[open] .ui-danger').click()");
      await waitFor(() => app.run("Boolean(document.querySelector('.trash-actions button:last-child'))"));
      await verifyCancelDialog(app, '.trash-actions button:last-child', 'Excluir memória definitivamente?');
      await app.run("document.querySelector('.trash-actions button:last-child').click()");
      await app.run("document.querySelector('dialog[open] .ui-danger').click()");
      await waitFor(() => app.run("document.querySelector('.memory-manager .ui-empty h2')?.textContent === 'Lixeira vazia'"));

      await clickPage('Especificações');
      await fill('#github-skills-repo', 'invalid');
      await app.run("document.querySelector('.github-skills-import button[type=submit]').click()");
      await waitFor(() => app.run("Boolean(document.querySelector('.github-skills-import .ui-error [role=alert]'))"));
      await main.run("process.mainModule.require('electron').dialog.showOpenDialog = async () => { throw Error('Falha de teste ao abrir pasta'); }; true");
      await app.run("document.querySelector('.projects summary').click()");
      await app.run("document.querySelector('.projects-menu > button').click()");
      await waitFor(() => app.run("document.querySelector('.content .ui-error [role=alert]')?.textContent.includes('Falha de teste ao abrir pasta')"));
      await app.run("document.querySelector('.content .ui-error button[aria-label=\"Fechar aviso\"]').click()");
      assert(await app.run("!document.querySelector('.content > .ui-error')"));

      await clickPage('Skills');
      await app.run("document.querySelector('.workflow-editor .ui-empty button').click()");
      await fill('.workflow-editor input', 'Workflow de teste');
      await fill('.workflow-inspector input', 'Etapa de teste');
      await fill('.workflow-inspector textarea', 'Instrução de teste');
      await app.run("document.querySelector('.workflow-save .primary.ui-compact').click()");
      await waitFor(() => app.run("Boolean(document.querySelector('.workflow-save .context-action'))"));
      await verifyCancelDialog(app, '.workflow-save .context-action', 'Excluir workflow?');
      await app.run("document.querySelector('.workflow-save .context-action').click()");
      await app.run("document.querySelector('dialog[open] .ui-danger').click()");
      await waitFor(() => app.run("document.querySelector('.workflow-editor .ui-empty h2')?.textContent === 'Nenhum workflow salvo'"));

      await clickPage('Central de agentes');
      for (const provider of ['claude', 'codex']) {
        await chooseHarness(provider);
        await fill('#session-task', 'Teste de interface ' + provider);
        await waitFor(() => app.run("document.querySelector('.launch .primary')?.disabled === false"));
        await app.run("document.querySelector('.launch .primary').click()");
        await verifySessionTitle(app, '.terminal-session-groups', provider, 'Teste de interface ' + provider);
        assert.deepEqual(await app.run(`Array.from(document.querySelectorAll('.conversation-views button'), button => {
          const style = getComputedStyle(button);
          return [style.borderBottomWidth, style.borderBottomColor];
        })`), [['2px', 'rgb(166, 205, 115)'], ['2px', 'rgba(0, 0, 0, 0)']]);
        await app.run("document.querySelector('.conversation-views button[aria-pressed=false]').click()");
        assert.equal(await app.run("document.querySelector('.conversation-views button[aria-pressed=true]').textContent.trim()"), 'CLI');
        const remove = '.agent-tree .session-delete';
        await verifyCancelDialog(app, remove, 'Excluir sessão permanentemente?');
        await app.run(`document.querySelector(${JSON.stringify(remove)}).click()`);
        await app.run("document.querySelector('dialog[open] .ui-danger').click()");
        await waitFor(() => app.run(`!document.querySelector('dialog[open]') && !document.querySelector(${JSON.stringify(remove)})`));
      }
      await shutdown(first);
      console.log('Claude e Codex: navegação, estados vazios, botões, alertas e confirmações padronizados.');
      return;
    }
    async function verifyWorkflowUi(workflowUi, workflowMain) {
      await workflowMain.run(`(() => {
        const { ClaudeCodeDriver, CodexDriver, AntigravityDriver } = process.mainModule.require('./providers/registry.cjs');
        for (const { prototype } of [ClaudeCodeDriver, CodexDriver, AntigravityDriver]) {
          const detect = prototype.detectBinaryPath;
          prototype.detectBinaryPath = function () {
            if (globalThis.availableWorkflowProviders?.includes(this.id) === false) return null;
            return this.id === 'antigravity' ? 'agy-fixture' : detect.call(this);
          };
        }
      })()`);
      await workflowUi.run("window.dispatchEvent(new Event('focus'))");
      const clickLabel = (selector, label) => workflowUi.run(`Array.from(document.querySelectorAll(${JSON.stringify(selector)}))
        .find(button => button.textContent.trim() === ${JSON.stringify(label)}).click()`);
      const fillWorkflowField = (selector, label, value, event = 'input') => workflowUi.run(`(() => {
        const container = Array.from(document.querySelectorAll(${JSON.stringify(selector)})).find(label =>
          Array.from(label.childNodes).filter(node => node.nodeType === Node.TEXT_NODE).map(node => node.textContent).join('').trim() === ${JSON.stringify(label)}
          || label.querySelector('.sr-only')?.textContent?.trim() === ${JSON.stringify(label)}
          || label.querySelector('.workflow-label-row > span:first-child')?.textContent?.trim() === ${JSON.stringify(label)}
          || label.querySelector('select')?.getAttribute('aria-label') === ${JSON.stringify(label)});
        const input = container.control || container.querySelector('input, select, textarea');
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set.call(input, ${JSON.stringify(value)});
        input.dispatchEvent(new Event(${JSON.stringify(event)}, { bubbles: true }));
      })()`);
      await clickLabel('.sidebar nav button', 'Workflows');
      await clickLabel('.workflow-editor button', 'Novo workflow');
      await fillWorkflowField('.workflow-editor label', 'Nome do workflow', 'Entrega pela interface');
      await fillWorkflowField('.workflow-editor label', 'Nome da etapa', 'Preparar');
      await fillWorkflowField('.workflow-editor label', 'Instruções da etapa', 'workflow-test: ui-prepare');
      await clickLabel('.workflow-editor button', 'Nova etapa');
      await fillWorkflowField('.workflow-editor label', 'Nome da etapa', 'Conferir');
      await fillWorkflowField('.workflow-editor label', 'Instruções da etapa', 'workflow-test: ui-check');
      await clickLabel('.workflow-editor button', 'Nova etapa');
      await fillWorkflowField('.workflow-editor label', 'Nome da etapa', 'Revisar');
      await fillWorkflowField('.workflow-editor label', 'Instruções da etapa', 'workflow-test: ui-review');
      await clickLabel('.workflow-segmented button', 'Subagente');
      await clickLabel('.workflow-editor summary', 'Escopo do subagente');
      await fillWorkflowField('.subagent-scope-fields label', 'Caminhos de leitura', 'src/api');
      await fillWorkflowField('.subagent-scope-fields label', 'Caminhos de escrita', 'tests/api');
      const modelFields = '.workflow-model-fields';
      const providerLabels = { claude: 'Claude Code', codex: 'OpenAI Codex', antigravity: 'Antigravity' };
      const providerOptions = () => workflowUi.run(`Array.from(document.querySelectorAll('.workflow-provider-pills button'), button => {
        const text = button.textContent.replace(/(?:\\s*·|\\s+Configurado)$/, '').trim();
        return text === 'Claude Code' ? 'claude' : text === 'OpenAI Codex' ? 'codex' : text === 'Antigravity' ? 'antigravity' : text;
      })`);
      const selectProvider = provider => workflowUi.run(`Array.from(document.querySelectorAll('.workflow-provider-pills button'))
        .find(button => button.textContent.replace(/(?:\\s*·|\\s+Configurado)$/, '').trim() === ${JSON.stringify(providerLabels[provider])}).click()`);
      const modelSettings = () => workflowUi.run(`({
        model: document.querySelector('${modelFields} input').value,
        effort: document.querySelector('${modelFields} select').value,
      })`);
      const providerSettings = {
        claude: { model: 'claude-workflow-test', effort: 'low' },
        codex: { model: 'codex-workflow-test', effort: 'high' },
        antigravity: { model: 'gemini-workflow-test', effort: 'xhigh' },
      };
      await waitFor(async () => (await providerOptions()).join() === 'claude,codex,antigravity');
      for (const [provider, catalogModel, otherModel, efforts] of [
        ['claude', 'claude-haiku-test', 'gpt-6.2-sol', ['', 'low', 'medium']],
        ['codex', 'gpt-6.2-sol', 'claude-haiku-test', ['', 'low', 'high']],
        ['antigravity', 'gemini-workflow-test', 'gpt-6.2-sol', ['', 'low', 'xhigh']],
      ]) {
        await selectProvider(provider);
        assert.equal(await workflowUi.run(`document.querySelectorAll('${modelFields} input').length`), 1);
        assert.equal(await workflowUi.run(`document.querySelectorAll('${modelFields} select').length`), 1);
        assert.deepEqual(await modelSettings(), { model: '', effort: '' });
        const catalogHas = model => workflowUi.run(`Array.from(document.querySelector('${modelFields} input').list.options)
          .some(option => option.value === ${JSON.stringify(model)})`);
        await waitFor(() => catalogHas(catalogModel));
        assert.equal(await catalogHas(otherModel), false);
        await fillWorkflowField(`${modelFields} label`, 'Modelo', catalogModel);
        assert.deepEqual(await workflowUi.run(`Array.from(document.querySelector('${modelFields} select').options, option => option.value)`), efforts);
        await fillWorkflowField(`${modelFields} label`, 'Modelo', providerSettings[provider].model);
        await fillWorkflowField(`${modelFields} label`, 'Esforço', providerSettings[provider].effort, 'change');
      }
      await selectProvider('claude');
      assert.deepEqual(await modelSettings(), providerSettings.claude);
      const refreshProviders = () => workflowUi.run("window.dispatchEvent(new Event('focus'))");
      try {
        for (const provider of ['codex', 'claude', 'antigravity']) {
          await workflowMain.run(`globalThis.availableWorkflowProviders = [${JSON.stringify(provider)}]; true`);
          await refreshProviders();
          await waitFor(async () => (await providerOptions()).join() === provider);
          assert.deepEqual(await modelSettings(), providerSettings[provider]);
        }
        await workflowMain.run('globalThis.availableWorkflowProviders = []; true');
        await refreshProviders();
        await waitFor(() => workflowUi.run(`Array.from(document.querySelectorAll('.workflow-inspector .hint'))
          .some(hint => hint.textContent.includes('Nenhum provedor disponível'))`));
        assert.deepEqual(await providerOptions(), []);
      } finally {
        await workflowMain.run('delete globalThis.availableWorkflowProviders; true');
      }
      await refreshProviders();
      await waitFor(async () => (await providerOptions()).join() === 'claude,codex,antigravity');
      await clickLabel('.workflow-editor button', 'Nova etapa');
      await fillWorkflowField('.workflow-editor label', 'Nome da etapa', 'Consolidar');
      await fillWorkflowField('.workflow-editor label', 'Instruções da etapa', 'workflow-test: ui-join');
      const stepId = name => workflowUi.run(`Array.from(document.querySelectorAll('[data-step]'))
        .find(item => item.querySelector('strong').textContent === ${JSON.stringify(name)}).dataset.step`);
      const selectStep = name => workflowUi.run(`Array.from(document.querySelectorAll('[data-step] button.workflow-node-select'))
        .find(item => item.querySelector('strong')?.textContent === ${JSON.stringify(name)}).click()`);
      await selectStep('Conferir');
      await fillWorkflowField('.workflow-editor label', 'Ir para', await stepId('Consolidar'), 'change');
      await selectStep('Preparar');
      await fillWorkflowField('.workflow-editor label', 'Subagentes em paralelo', await stepId('Revisar'), 'change');
      assert.ok(await workflowUi.run('document.querySelector("[aria-label=\\"Diagrama do workflow\\"]").textContent.includes("Turno concluído")'));
      assert.ok(await workflowUi.run('document.querySelector("[aria-label=\\"Diagrama do workflow\\"]").textContent.includes("Em paralelo")'));
      await clickLabel('.workflow-editor button', 'Salvar');
      await waitFor(() => workflowUi.run('document.querySelector(".workflow-editor [role=status]")?.textContent === "Workflow salvo."'));
      await selectStep('Revisar');
      assert.deepEqual(await workflowUi.run('window.arsenal.listWorkflows().then(items => items[0].steps.find(step => step.name === "Revisar").subagentScope)'),
        { read: ['src/api'], write: ['tests/api'] });
      for (const provider of ['codex', 'claude', 'antigravity']) {
        await selectProvider(provider);
        assert.deepEqual(await modelSettings(), providerSettings[provider]);
      }
      const workflowId = await workflowUi.run('window.arsenal.listWorkflows().then(items => items[0].id)');
      await clickLabel('.sidebar nav button', 'Central de agentes');
      for (const provider of ['claude', 'codex']) {
        await chooseHarness(provider, workflowUi);
        await workflowUi.run(`(() => {
          const task = document.querySelector('#session-task');
          Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(task, ${JSON.stringify('workflow-test: ui-start-' + provider)});
          task.dispatchEvent(new Event('input', { bubbles: true }));
        })()`);
        await waitFor(() => workflowUi.run('!document.querySelector(".launch .primary")?.disabled'));
        await workflowUi.run('document.querySelector(".launch .primary").click()');
        await waitFor(() => workflowUi.run(`document.querySelector('.conversation-history')?.textContent.includes(${JSON.stringify('Workflow stage: ui-start-' + provider)})`));
        if (provider === 'codex') {
          assert.equal(await loadedIcon(workflowUi, '.session-provider-icon.codex img', 96), codexIcon);
        } else {
          assert.equal(await workflowUi.run("document.querySelector('.session-provider-icon.claude')?.textContent"), '✳');
        }
        await waitFor(() => workflowUi.run('!document.querySelector(".orchestrator-stop")'));
        await fillWorkflowField('.orchestrator-composer label', 'Workflow da próxima tarefa', workflowId, 'change');
        await workflowUi.run(`(() => {
          const task = document.querySelector('.orchestrator-composer textarea');
          Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(task, 'Executar etapas pela interface');
          task.dispatchEvent(new Event('input', { bubbles: true }));
        })()`);
        await workflowUi.run('document.querySelector(".orchestrator-composer button[type=submit]").click()');
        await waitFor(() => workflowUi.run(`document.querySelector('.workflow-chat-status [data-status="completed"]')
          && document.querySelector('.workflow-chat-status').textContent.includes('Etapa 4 · Consolidar')`)).catch(async error => {
          const status = await workflowUi.run(`({ workflow: document.querySelector('.workflow-chat-status')?.textContent,
            input: document.querySelector('.orchestrator-composer')?.textContent,
            history: document.querySelector('.conversation-history')?.textContent.slice(-1000) })`);
          throw new Error(`${provider}: ${error.message}\n${JSON.stringify(status)}`);
        });
        assert.ok(await workflowUi.run(`document.querySelector('.conversation-history').textContent.includes('Workflow stage: ui-check')`));
        assert.ok(await workflowUi.run(`document.querySelector('.conversation-history').textContent.includes('Workflow stage: ui-review')`));
        const saved = await waitFor(() => workflowUi.run(`window.arsenal.snapshot()
          .then(({ project, selection }) => window.arsenal.readContext(project, selection.contextId ?? 'geral'))
          .then(context => context.agents.find(agent => agent.workflowChild && agent.driver === ${JSON.stringify(provider)} && agent.exitCode === 0))`));
        assert.ok(saved.parentId);
        assert.equal(saved.model, provider + '-workflow-test');
        assert.equal(saved.effort, provider === 'claude' ? 'low' : 'high');
        assert.equal(saved.delivery, undefined);
      }
    }
    if (process.argv.includes('--workflows-only')) {
      await verifyWorkflowUi(app, main);
      await shutdown(first);
      console.log('Claude e Codex: editor e chat do workflow verificados.');
      return;
    }
    const composer = '.orchestrator-composer textarea';
    const chatKey = (key, code, windowsVirtualKeyCode) => app.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode });
    const projectNotes = 'Notas gerais existentes';
    const localNotes = 'Notas exclusivas da aba Memórias';
    const readAgentMemory = (connection = app) => connection.run(`window.arsenal.readContext(${JSON.stringify(alpha)}, 'geral')`);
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
    const workerModels = {
      claude: { model: '', effort: 'high', label: 'claude-sonnet-test · esforço high' },
      codex: { model: 'gpt-6-luna', effort: 'medium', label: 'gpt-6-luna · esforço medium' },
    };
    const workerModelSelector = '[aria-label="Modelo e esforço do subagente"]';
    const usageSessions = [];
    try {
    for (const [parent, child] of [['claude','codex'],['codex','claude']]) {
      await app.run('document.querySelector(".switch button").click()');
      await chooseHarness(parent);
      await waitFor(() => app.run('document.querySelector("#session-model")?.tagName === "SELECT"'));
      await fill('#session-model', '', 'change');
      await fill('#session-effort', '', 'change');
      await app.run('document.querySelector(".cli-diagnostics button").click()');
      await waitFor(() => app.run('document.querySelector(".cli-diagnostics [role=status]")?.textContent.includes('
        + JSON.stringify(parent === 'claude' ? 'Autenticado' : 'codex login') + ')'));
      assert(await app.run('document.querySelector(".cli-diagnostics [role=status]").textContent.includes(' + JSON.stringify(parent + ' fixture 1.0') + ')'));
      await selectSkills();
      await fill('#session-task','Iniciar conversa');
      await waitFor(() => app.run('!document.querySelector(".launch .primary")?.disabled'));
      await app.run('document.querySelector(".launch .primary").click()');
      await waitFor(() => app.run('Boolean(document.querySelector(".orchestrator-composer")) && document.querySelectorAll(".agent-root-label button").length === ' + (parent === 'claude' ? 1 : 2)));
      await verifySessionTitle(app, '.terminal-session-groups', parent, 'Iniciar conversa');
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
      assert(await app.run('Boolean(document.querySelector(".conversation-approval"))'));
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
      await waitFor(() => app.run('Boolean(document.querySelector(".terminal-hidden-trigger"))'));
      if (parent === 'codex') {
        await app.run('document.querySelector(".terminal-session-groups .terminal-tab-select").click()');
        assert.equal(await app.run('document.querySelector(".orchestrator-composer textarea").value'), '');
      }
      await app.run('document.querySelector(".terminal-hidden-trigger").click()');
      await waitFor(() => app.run('Boolean(document.querySelector(".terminal-hidden-dialog .terminal-hidden-open"))'));
      await app.run('document.querySelector(".terminal-hidden-dialog .terminal-hidden-open").click()');
      await waitFor(() => app.run('document.querySelector(".conversation-approval")?.textContent.includes("mkdir test-example")'));
      assert.equal(await app.run('document.querySelector(".orchestrator-composer textarea").value'), 'Meu rascunho');
      await app.run('document.querySelector(".terminal-actions button").click()');
      assert(await app.run('document.querySelector("dialog.ui-confirm[open]")?.textContent.includes("aguardando execução")'));
      await app.run('document.querySelector("dialog.ui-confirm[open] button").click()');
      await app.run('Array.from(document.querySelectorAll(".conversation-queue button")).find(button => button.textContent === "Remover da fila").click()');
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
      await waitFor(() => app.run('Boolean(document.querySelector("dialog.delegate-dialog:modal .launch"))'));
      if (parent === 'claude') assert.equal(await app.run('document.querySelector("#session-task").value'), 'Revisar a tarefa');
      await chooseHarness(child);
      await selectSkills();
      await fill('#session-task','Revisar a tarefa');
      const { model, effort, label } = workerModels[child];
      await waitFor(() => app.run('document.querySelector("#session-model")?.tagName === "SELECT"'));
      await fill('#session-model', model, 'change');
      await fill('#session-effort', effort, 'change');
      await waitFor(() => app.run('!document.querySelector(".launch .primary")?.disabled'));
      await app.run('document.querySelector(".launch .primary").click()');
      await waitFor(() => app.run('document.querySelector(\'[aria-label="Conversa do subagente"] .conversation-message.user\')?.textContent.includes("Revisar a tarefa")'));
      await verifySessionTitle(app, '.terminal-session-members', child, 'Revisar a tarefa');
      await waitFor(() => app.run('(() => { const status = document.querySelector(".conversation-status[data-activity-state=\\"running\\"]"); const text = status?.textContent || ""; return text.includes("Em execução") || text.includes("worker-ready"); })()'));
      await waitFor(() => app.run('Boolean(document.querySelector(".conversation-tools summary"))'));
      await app.run('document.querySelector(".conversation-tools summary").click()');
      await waitFor(() => app.run('document.querySelector(".conversation-tool summary")?.textContent.includes("worker-ready")'));
      await waitFor(() => app.run(`document.querySelector(${JSON.stringify(workerModelSelector)})?.textContent === ${JSON.stringify(label)}`));
      for (const selector of ['.terminal-session-members .terminal-tab-select[aria-pressed=true]', '.agent-children .agent-open[aria-pressed=true]']) {
        assert(await app.run(`document.querySelector(${JSON.stringify(selector)})?.textContent.includes(${JSON.stringify(label)})`));
      }
      assert(await app.run(`(() => {
        const info = document.querySelector('.terminal-tab.active .terminal-session-model');
        return info.clientWidth > 0 && info.scrollWidth <= info.clientWidth;
      })()`));
      assert.equal(await app.run('Boolean(document.querySelector(".orchestrator-composer"))'), false);
      const workerId = (await readAgentMemory()).agents.find(agent => agent.driver === child && agent.task === 'Revisar a tarefa').id;
      await assert.rejects(app.run(`window.arsenal.sendPrompt(${JSON.stringify(workerId)}, 'Mensagem extra')`), /orquestrador integrado foi encerrado/);
      await app.run('document.querySelectorAll(".conversation-views button")[1].click()');
      await waitFor(() => app.run('Boolean(document.querySelector(".terminal-search, .terminal-find")) && !document.querySelector(".conversation-history")'));
      assert.equal(await app.run('Boolean(document.querySelector(".orchestrator-composer"))'), false);
      await app.run('document.querySelectorAll(".conversation-views button")[0].click()');
      await fs.writeFile(path.join(fixtureBin, child + '-finish-review'), '');
      await waitFor(() => app.run('document.querySelector(".conversation-markdown strong")?.textContent === "Revisão concluída"'));
      await waitFor(() => app.run('!document.querySelector(".conversation-spinner")'));
      await waitFor(() => app.run('Array.from(document.querySelectorAll(".agent-children .agent-status")).filter(item => item.textContent === "Repasse respondido").length === ' + (parent === 'claude' ? 1 : 2)));
      await app.run('Array.from(document.querySelectorAll(".agent-root .agent-open")).at(-1).click()');
      const review = 'Review result from ' + child;
      await waitFor(() => app.run('document.querySelector(".conversation-handoff")?.textContent.includes(' + JSON.stringify(review) + ')'));
      await waitFor(() => app.run(`[...document.querySelectorAll(".conversation-message.assistant")]
        .some(entry => entry.textContent.includes(${JSON.stringify('Review delivered by ' + parent)}))`));
      await waitFor(() => app.run('!document.querySelector(".orchestrator-stop")'));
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
      const workerDraft = projectNotes + '\n\nReview result from ' + child + '\n\n**Revisão concluída**';
      await waitFor(() => app.run(`document.querySelector(${JSON.stringify(summaryEditor)})?.value === ${JSON.stringify(workerDraft)}`));
      if (parent === 'codex') {
        await app.run('document.querySelector(".memory-editor button").click()');
        await waitFor(async () => (await readProjectNotes()) === workerDraft);
      } else {
        await app.run('document.querySelector(".memory-editor button[type=button]").click()');
      }
      await app.run('Array.from(document.querySelectorAll(".conversation-message.assistant")).find(item => item.textContent.includes('
        + JSON.stringify('Manual reply from ' + parent) + ')).querySelector("button").click()');
      await waitFor(() => app.run('document.querySelector(".session-handoff-editor textarea")?.value.includes(' + JSON.stringify('Manual reply from ' + parent) + ')'));
      const handoff = 'Repasse salvo pelo app em ' + parent;
      await fill('.session-handoff-editor textarea', handoff);
      await app.run('document.querySelector("dialog:modal:has(.session-handoff-editor) .ui-modal-footer button[type=submit]").click()');
      await waitFor(() => app.run('!document.querySelector(".session-handoff-editor")'));
      await app.run('Array.from(document.querySelectorAll(".terminal-actions button")).find(button => button.textContent === "Editar repasse").click()');
      await waitFor(() => app.run('document.querySelector(".session-handoff-editor textarea")?.value === ' + JSON.stringify(handoff)));
      await app.run('document.querySelector("dialog:modal:has(.session-handoff-editor) .ui-modal-footer button[type=button]").click()');
      const previousModel = parent === 'codex' ? 'gpt-6.2-sol' : 'claude-sonnet-test';
      const newModel = parent === 'codex' ? 'gpt-6-luna' : 'claude-haiku-test';
      const modelLabel = '[aria-label="Modelo atual"]';
      assert(await app.run(`document.querySelector('${modelLabel}').textContent.startsWith('${previousModel}')`));
      await app.run('document.querySelector(".conversation-model-status button").click()');
      const modelSelect = '.conversation-model .model-inputs > .ui-field:first-child select';
      const effortSelect = '.conversation-model .model-inputs > .ui-field:nth-child(2) select';
      const catalog = parent === 'codex' ? [previousModel, newModel] : [previousModel, newModel, 'haiku'];
      const expectedOptions = ['', ...catalog, ':manual'];
      const modelOptions = () => app.run(`Array.from(document.querySelector(${JSON.stringify(modelSelect)}).options, option => option.value)`);
      const selectedModel = () => app.run(`document.querySelector(${JSON.stringify(modelSelect)}).value`);
      await waitFor(async () => (await modelOptions()).length === expectedOptions.length);
      assert.deepEqual(await modelOptions(), expectedOptions, `Catálogo completo de ${parent} com um modelo ativo`);
      assert.equal(await selectedModel(), '', 'A sessão começa com o padrão do provedor');
      const modelLayout = await app.run(`(() => {
        const panel = document.querySelector('.conversation-model .model-fields');
        const toolbar = panel.closest('.orchestrator-composer');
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
      await waitFor(() => app.run(`document.querySelector('${modelLabel}').textContent === '${newModel} • low'`));
      await app.run('document.querySelector(".conversation-model-status button").click()');
      assert.equal(await selectedModel(), newModel);
      assert.deepEqual(await modelOptions(), expectedOptions, `Catálogo completo de ${parent} com um modelo selecionado`);
      await fill(effortSelect, 'medium', 'change');
      await app.run('document.querySelector(".conversation-model .model-toolbar button").click()');
      await waitFor(() => app.run(`document.querySelector('${modelLabel}').textContent === '${newModel} • medium'`));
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
      await fill(composer, 'conversation-link-check');
      await app.run('document.querySelector(".orchestrator-composer button[type=submit]").click()');
      await verifyConversationLinks(app, main, alpha, parent);
      await fill(composer, 'usage-first');
      await chatKey('Enter', 'Enter', 13);
      await waitFor(() => app.run(`document.querySelector('.conversation-token-counts')?.textContent.startsWith('Última tarefa 61Total de entrada ')
        && document.querySelector('.conversation-token-counts')?.textContent.includes('Total de saída ')
        && document.querySelector('.conversation-usage summary').textContent.includes('63%')`));
      await app.run(`document.querySelector('.conversation-usage summary').click()`);
      assert(await app.run(`document.querySelector('.conversation-usage-limits li').textContent.includes('5 horas')`));
      assert.equal(await app.run(`document.querySelector('.conversation-usage-limits li small').textContent.includes('Consulta às')`), true);
      await app.run(`document.querySelector('.conversation-usage summary').click()`);
      usageSessions.push((await readAgentMemory()).agents.find(agent => agent.driver === parent && agent.task === 'Iniciar conversa').id);
      await fill(composer, 'chat-interaction');
      await chatKey('Enter', 'Enter', 13);
      await waitFor(() => app.run('document.querySelector(".streaming")?.textContent.includes("Resposta em partes") && Boolean(document.querySelector(".conversation-question"))'));
      assert(await app.run('document.querySelector(".conversation-status").textContent.includes("exemplo.txt")'));
      await pasteImage();
      await fill(composer, 'Rascunho com imagem');
      await chatKey('Enter', 'Enter', 13);
      await waitFor(() => app.run('document.querySelector(".conversation-queue")?.textContent.includes("Rascunho com imagem")'));
      await app.run('document.querySelector(".conversation-queue").open = true; Array.from(document.querySelectorAll(".conversation-queue button")).find(button => button.textContent === "Voltar ao rascunho").click()');
      await waitFor(() => app.run(`document.querySelector(${JSON.stringify(composer)}).value === 'Rascunho com imagem' && document.querySelector('.orchestrator-images img')?.naturalWidth === 1`));
      await app.run('document.querySelector(".conversation-question input[value=Detalhado]").click(); document.querySelector(".conversation-question button[type=submit]").click()');
      await waitFor(() => app.run('!document.querySelector(".streaming") && !document.querySelector(".conversation-question") && Array.from(document.querySelectorAll(".conversation-message.assistant")).filter(item => item.textContent.includes("Resposta em partes")).length === 1'));
      await app.run(`Array.from(document.querySelectorAll('.conversation-tools > summary'))
        .find(summary => summary.textContent.includes('exemplo.txt')).click()`);
      await waitFor(() => app.run('document.querySelectorAll(".conversation-tools[open] .conversation-file").length === 3'));
      assert(await app.run('document.querySelector(".conversation-tools[open] > summary").textContent.includes("3 alterações")'));
      assert(!await app.run('Boolean(document.querySelector(".conversation-diff"))'));
      await app.run(`document.querySelectorAll('.conversation-file > summary').forEach(summary => summary.click())`);
      await waitFor(() => app.run('document.querySelectorAll(".conversation-diff").length === 3'));
      assert(await app.run('document.querySelector(".conversation-diff .diff-add .diff-text").textContent === "+depois"'));
      const renderedCode = await app.run(`(() => {
        const code = document.querySelectorAll('.conversation-diff')[1];
        const added = code.querySelector('.diff-add');
        const removed = code.querySelector('.diff-remove');
        const last = document.querySelectorAll('.conversation-diff')[2];
        return {
          added: added.querySelector('.diff-text').textContent,
          removed: removed.querySelector('.diff-text').textContent,
          after: [...added.querySelectorAll('.diff-number')].map(cell => cell.textContent),
          before: [...removed.querySelectorAll('.diff-number')].map(cell => cell.textContent),
          secondHunk: code.querySelector('.diff-add:last-child')?.querySelectorAll('.diff-number')[1]?.textContent ?? null,
          canScroll: last.scrollWidth > last.clientWidth,
          preservesLine: last.querySelector('.diff-line:last-child .diff-text').textContent.endsWith('// end of line'),
        };
      })()`);
      const codex = parent === 'codex';
      assert.equal(renderedCode.added, '+\tconst value = "after";');
      assert.equal(renderedCode.removed, '-\tconst value = "before";');
      assert.deepEqual(renderedCode.after, codex ? ['', '8'] : []);
      assert.deepEqual(renderedCode.before, codex ? ['8', ''] : []);
      assert.equal(renderedCode.secondHunk, codex ? '25' : null);
      assert.equal(renderedCode.canScroll, true);
      assert.equal(renderedCode.preservesLine, true);
      await app.run(`Array.from(document.querySelectorAll('.conversation-tool summary'))
        .find(summary => /(?:Saída|Concluído) · /.test(summary.textContent)).click()`);
      assert(await app.run('document.querySelector(".conversation-tool[open] pre").innerText.includes("  indented output")'));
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
      console.log(await fs.readFile(path.join(fixtureBin, 'events.log'), 'utf8').catch(failure => {
        if (failure.code !== 'ENOENT') throw failure;
        return 'Nenhum evento dos CLIs foi registrado.';
      }));
      await shutdown(first);
      throw error;
    }
    const events = (await fs.readFile(path.join(fixtureBin,'events.log'),'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(events.filter(event => event.value === 'instructions-missing').length, 0);
    for (const parent of ['claude','codex']) {
      assert.equal(events.filter(event => event.name === parent && event.value === 'multi-skills-orchestrator').length, 1);
      assert.equal(events.filter(event => event.name === parent && event.value === 'multi-skills-worker').length, 1);
      assert.equal(events.filter(event => event.name === parent && event.value === 'instructions-present').length, 4);
      assert.equal(events.filter(event => event.name === parent && event.value === 'approval-answered').length, 1);
      const finished = events.findIndex(event => event.name === parent && event.value === 'initial-done');
      assert.ok(finished >= 0);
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
    console.log('Claude e Codex: links web, arquivos, pastas e destinos inválidos verificados.');
    console.log('Claude e Codex: colagem, prévia, remoção, envio e persistência das imagens verificados.');
    console.log('Claude e Codex: modelo ativo, transferência de contexto, recuperação de falha e persistência da troca verificados.');
    const providerSwitches = [];
    const chatProvider = '[aria-label="Provedor do chat"]';
    async function verifyProviderAlignment(provider) {
      const layout = await app.run(`(() => {
        const select = document.querySelector(${JSON.stringify(chatProvider)});
        const label = select.previousElementSibling;
        const [icon, name, arrow] = label.children;
        const center = element => {
          const { top, height } = element.getBoundingClientRect();
          return top + height / 2;
        };
        const control = select.getBoundingClientRect();
        return {
          value: select.value,
          name: name.textContent,
          optionName: select.selectedOptions[0].textContent,
          offsets: [icon, name, arrow].map(element => center(element) - center(select)),
          hitTargets: [control.left + 8, control.right - 8].map(x =>
            document.elementFromPoint(x, center(select)) === select),
        };
      })()`);
      assert.equal(layout.value, provider);
      assert.equal(layout.name, layout.optionName);
      assert(layout.offsets.every(offset => Math.abs(offset) <= 0.5), `${provider}: ${layout.offsets}`);
      assert.deepEqual(layout.hitTargets, [true, true], `${provider}: seletor inteiro clicável`);
    }
    const providerValue = () => app.run(`document.querySelector('${chatProvider}')?.value`);
    const sendChat = () => app.run('document.querySelector(".orchestrator-composer button[type=submit]").click()');
    const chatContains = (value) => app.run(`document.querySelector('.conversation-history')?.textContent.includes(${JSON.stringify(value)})`);
    const fixtureEvents = async () => (await fs.readFile(path.join(fixtureBin, 'events.log'), 'utf8')).trim().split('\n').map(JSON.parse);
    async function verifyComposerLayout(provider) {
      assert.deepEqual(await app.run(`(() => {
        const card = document.querySelector('.orchestrator-composer-card');
        const bar = card.querySelector('.orchestrator-composer-options');
        const [provider, workflow] = bar.querySelectorAll('.orchestrator-picker');
        const autonomy = bar.querySelector('.autonomous-chat-toggle');
        const model = bar.querySelector('[aria-label="Modelo atual"]');
        const send = bar.querySelector('.orchestrator-send');
        const bounds = element => element.getBoundingClientRect();
        const stacked = bounds(card.querySelector('.orchestrator-input')).bottom === bounds(bar).top;
        const aligned = bounds(provider).top === bounds(workflow).top &&
          bounds(workflow).top === bounds(autonomy).top &&
          bounds(workflow).left - bounds(provider).right <= 16;
        const modelBesideSend = bounds(model).right < bounds(send).left;
        const dock = card.closest('.terminal-dock');
        const history = dock.querySelector('.conversation-history');
        const center = element => bounds(element).left + bounds(element).width / 2;
        const area = card.closest('.orchestrator-composer-area');
        dock.style.width = '1100px';
        const centered = bounds(area).width > bounds(card).width &&
          Math.abs(center(card) - center(area)) < 1 &&
          Math.abs(center(history) - center(area)) < 1 &&
          bounds(history).width === bounds(card).width;
        dock.style.removeProperty('width');
        card.style.width = '205px';
        const wraps = bounds(workflow).top > bounds(provider).top &&
          Array.from(bar.children).every(item => bounds(item).right <= bounds(bar).right);
        card.style.removeProperty('width');
        return { stacked, aligned, modelBesideSend, centered, wraps, provider: provider.querySelector('select').value };
      })()`), { stacked: true, aligned: true, modelBesideSend: true, centered: true, wraps: true, provider });
      const picker = `document.querySelector('${chatProvider}')`;
      await waitFor(() => app.run(`!${picker}.disabled`));
      await app.run(`${picker}.focus()`);
      await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' });
      await app.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
      await waitFor(() => app.run(`${picker}.matches(':open')`)).catch(async error => {
        const state = await app.run(`({
          focused: document.activeElement === ${picker},
          appearance: getComputedStyle(${picker}).appearance,
          pickerAppearance: getComputedStyle(${picker}, '::picker(select)').appearance,
        })`);
        throw new Error(`${provider}: ${error.message} ${JSON.stringify(state)}`, { cause: error });
      });
      const optionIcons = await app.run(`Array.from(${picker}.options, option => {
        const icon = option.querySelector('.orchestrator-provider-icon');
        const rect = icon.getBoundingClientRect();
        const image = icon.querySelector('img');
        const visible = rect.width > 0 && rect.height > 0 &&
          rect.bottom <= option.getBoundingClientRect().bottom;
        const loaded = image ? image.naturalWidth > 0 : getComputedStyle(icon, '::before').content === '"✳"';
        return [option.value, option.label, visible && loaded];
      })`);
      assert.deepEqual(optionIcons, [
        ['claude', 'Claude Code', true],
        ['codex', 'OpenAI Codex', true],
        ['antigravity', 'Antigravity', true],
      ]);
      await chatKey('Escape', 'Escape', 27);
      await waitFor(() => app.run(`!${picker}.matches(':open') && document.activeElement === ${picker}`));
      assert.equal(await providerValue(), provider);
    }
    const delegationTargets = { claude: 'codex', codex: 'antigravity', antigravity: 'claude' };
    async function verifyChatMcp(target, original) {
      await verifyComposerLayout(target);
      await verifyViewPosition(app, target);
      const integrations = '.orchestrator-integrations-toggle';
      await app.run(`document.querySelector('${integrations}').click()`);
      assert(await app.run('Boolean(document.querySelector(".chat-integrations legend"))'));
      await verifyChatSkillScroll(app, target);
      await fill(composer, '/mcp');
      await sendChat();
      const mcpPanel = '.orchestrator-composer [aria-label="Integração MCP"]';
      await waitFor(() => app.run(`document.querySelector(${JSON.stringify(mcpPanel)})?.textContent.includes(${JSON.stringify((target === 'antigravity' ? 'agy' : target) + ' mcp add')})`));
      await fill(composer, '/skills');
      await sendChat();
      await app.run(`Array.from(document.querySelectorAll('.chat-integrations label'))
        .find(label => label.textContent.includes('Skill multi teste A')).querySelector('input').click()`);
      const destination = delegationTargets[target];
      const delegatedTask = 'Conferir a documentação pelo chat';
      const linked = async () => (await readAgentMemory()).agents.filter(agent =>
        agent.parentId === original.id && agent.task === delegatedTask && agent.driver === destination);
      const previousChildren = new Set((await linked()).map(agent => agent.id));
      await fill(composer, 'chat-mcp-test ' + destination);
      await sendChat();
      await waitFor(() => app.run('Boolean(document.querySelector(".orchestrator-stop") && document.querySelector(".orchestrator-force-send"))'));
      assert.deepEqual(await app.run(`(() => {
        const card = document.querySelector('.orchestrator-composer-card');
        const bar = card.querySelector('.orchestrator-composer-options');
        const dock = card.closest('.terminal-dock');
        // The dock can be wide while the composer still caps its width at 870px.
        // Give the single-row case room for the same controls with either system font.
        dock.style.width = '1100px';
        dock.style.setProperty('--orchestrator-chat-width', '1024px');
        const bounds = element => element.getBoundingClientRect();
        const [provider, workflow, caveman] = bar.querySelectorAll('.orchestrator-picker');
        const autonomy = bar.querySelector('.autonomous-chat-toggle');
        const model = bar.querySelector('[aria-label="Modelo atual"]');
        const stop = bar.querySelector('.orchestrator-stop');
        const force = bar.querySelector('.orchestrator-force-send');
        const send = bar.querySelector('.orchestrator-send');
        const rowTop = bounds(provider).top;
        const barRect = bounds(bar);
        const controls = [provider, workflow, caveman, autonomy, stop, force, send];
        const singleRow = controls.every(el => Math.abs(bounds(el).top - rowTop) <= 1) &&
          Math.abs((bounds(model).top + bounds(model).height / 2) - (rowTop + bounds(provider).height / 2)) <= 2;
        const withinBar = [...controls, model].every(el => bounds(el).left >= barRect.left - 0.5 && bounds(el).right <= barRect.right + 0.5);
        const ordered = bounds(model).right <= bounds(stop).left &&
          bounds(stop).right <= bounds(force).left &&
          bounds(force).right <= bounds(send).left;
        const forceLabel = force.getAttribute('aria-label');
        dock.style.removeProperty('--orchestrator-chat-width');
        dock.style.removeProperty('width');
        return { singleRow, withinBar, ordered, forceLabel };
      })()`), { singleRow: true, withinBar: true, ordered: true, forceLabel: 'Forçar envio' });
      const respondToDelegation = async (task, decision, verify = []) => {
        await waitFor(() => app.run(`document.querySelector('.conversation-approval')?.textContent.includes(${JSON.stringify(task)})`));
        const preview = await app.run('document.querySelector(".conversation-approval").textContent');
        for (const detail of verify) assert(preview.includes(detail), preview);
        await app.run(`Array.from(document.querySelectorAll('.conversation-approval button'))
          .find(button => button.textContent === ${JSON.stringify(decision)}).click()`);
      };
      await respondToDelegation('Tarefa recusada pelo chat', 'Negar');
      const model = { claude: 'claude-sonnet-test', codex: 'gpt-6.2-sol', antigravity: 'gemini-pro' }[destination];
      const providerName = { claude: 'Claude Code', codex: 'OpenAI Codex', antigravity: 'Antigravity' }[destination];
      await respondToDelegation(delegatedTask, 'Permitir uma vez',
        [`Modelo: ${model} (escolhido)`, 'Esforço: high (escolhido)', `Provedor: ${providerName}`, 'README.md', 'mcp-child.txt']);
      await waitFor(() => chatContains('Documentação conferida por ' + destination));
      await waitFor(() => chatContains('Repasse de documentação recebido por ' + target));
      const statusReplies = () => app.run(`[...document.querySelectorAll('.conversation-message.assistant')]
        .filter(entry => entry.textContent.includes('Subagente concluído confirmado pelo MCP')).length`);
      const previousStatusReplies = await statusReplies();
      await fill(composer, 'chat-mcp-status-test ' + destination);
      await sendChat();
      await waitFor(async () => (await statusReplies()) === previousStatusReplies + 1
        && await app.run('!document.querySelector(".orchestrator-stop")'));
      const filename = `handoff-test-${target}-${original.id}.txt`;
      const targetFile = path.join(original.worktree?.path ?? alpha, filename);
      await assert.rejects(fs.access(targetFile), { code: 'ENOENT' });
      const command = 'write ' + filename;
      await fill(composer, 'approval-test ' + JSON.stringify({ command }));
      await sendChat();
      await respondToDelegation(command, 'Permitir uma vez');
      await waitFor(async () => (await fs.readFile(targetFile, 'utf8')) === 'approved');
      if (target === 'codex') {
        for (const [action, button] of [['decline', 'Negar'], ['accept', 'Permitir uma vez']]) {
          await fill(composer, 'codex-mcp-approval-test ' + action);
          await sendChat();
          await respondToDelegation('Permitir a consulta MCP de teste?', button);
          await waitFor(() => chatContains('Decisão MCP recebida: ' + action));
        }
      }
      assert(await chatContains('Integração MCP verificada por ' + target));
      assert(await chatContains('Skills aplicadas · Skill multi teste A'));
      assert.equal(await app.run('document.querySelector(".chat-integrations input:checked")'), null);
      const delegated = (await linked()).filter(agent => !previousChildren.has(agent.id));
      assert.deepEqual(delegated.map(({ task, driver, model, effort }) => ({ task, driver, model, effort })),
        [{ task: delegatedTask, driver: destination, model, effort: 'high' }]);
      // readContext returns a summary. The persisted session holds the full scope.
      const sessionFile = path.join((await readAgentMemory()).location, 'sessions', delegated[0].id + '.json');
      assert.deepEqual(JSON.parse(await fs.readFile(sessionFile, 'utf8')).subagentScope,
        { read: ['README.md'], write: ['mcp-child.txt'] });
      const bridge = (await fixtureEvents()).findLast(event => event.name === target && event.value.mcpUrl).value.mcpUrl;
      await assert.rejects(fetch(bridge));
      await app.run(`document.querySelector('${integrations}').click()`);
      assert(await app.run('!document.querySelector(".chat-integrations")'));
    }
    const agyFixture = path.join(fixtureBin, 'agy.cjs');
    const agyCli = await fs.readFile(path.join(__dirname, '..', 'fixtures', 'antigravity-cli.cjs'), 'utf8');
    await fs.writeFile(agyFixture, windows ? agyCli : `#!${process.execPath}\n${agyCli}`, { mode: 0o755 });
    await main.run(`(() => {
      const { AntigravityDriver } = process.mainModule.require('./providers/registry.cjs');
      AntigravityDriver.prototype.detectBinaryPath = async () => ${JSON.stringify(windows ? agyFixture + '.cmd' : agyFixture)};
      AntigravityDriver.prototype.getNpmShimInvocation = async (_, args) => ({
        command: ${JSON.stringify(process.execPath)}, commandArgs: [${JSON.stringify(agyFixture)}, ...args],
      });
      const { BrowserWindow } = process.mainModule.require('electron');
      for (const window of BrowserWindow.getAllWindows()) window.webContents.send('arsenal:event', { type: 'workspace-changed' });
    })()`);
    for (const [driver, model] of [
      ['claude', 'claude-haiku-test'], ['codex', 'gpt-6-luna'], ['antigravity', 'gemini-flash'],
    ]) {
      const launch = options => app.run(`window.arsenal.launch(${JSON.stringify({ project: alpha, contextId: 'geral', driver, ...options })})`);
      const parent = await launch({ mode: 'interactive', integrated: true, prompt: 'usage-first' });
      const task = 'Localize a definição usada no teste ' + driver;
      const child = await launch({ mode: 'background-subagent', parentId: parent.id, prompt: task });
      assert.equal(child.driver, driver);
      assert.equal(child.model, model);
      assert.equal(child.effort, 'low');
      const completed = await waitFor(async () => (await readAgentMemory()).agents.find(agent => agent.id === child.id && agent.exitCode === 0));
      assert.equal(completed.model, model);
      assert.equal(completed.parentId, parent.id);

      const scoped = (prompt, subagentScope) => launch({ mode: 'background-subagent', parentId: parent.id, prompt, subagentScope });
      const held = await scoped('scope-hold ' + driver, { write: ['src/api'] });
      let overlapping;
      let queueError;
      const queued = scoped('Leia a API depois da escrita ' + driver, { read: ['src/api/schema.ts'] })
        .then(session => { overlapping = session; }, error => { queueError = error; });
      try {
        const independent = await scoped('Leia os testes independentes ' + driver, { read: ['tests'] });
        assert.notEqual(independent.id, held.id);
        assert.equal(overlapping, undefined, 'a leitura que sobrepõe a escrita deve esperar');
      } finally {
        await fs.writeFile(path.join(fixtureBin, 'release-scope-' + driver), '');
        await queued;
      }
      if (queueError) throw queueError;
      assert.equal(overlapping.parentId, parent.id);

      const autoTitle = 'Verificar padrões da nova sessão auto-handoff ' + driver;
      await app.run('document.querySelector(".switch button").click()');
      await chooseHarness(driver);
      await fill('#session-task', autoTitle);
      await waitFor(() => app.run('document.querySelector(".launch .primary")?.disabled === false'));
      await app.run('document.querySelector(".launch .primary").click()');
      const autoParent = await waitFor(async () => (await readAgentMemory()).agents.find(agent => agent.task === autoTitle));
      await waitFor(() => app.run(`[...document.querySelectorAll('.conversation-message.user')].some(entry => entry.textContent.includes(${JSON.stringify(autoTitle)}))
        && !document.querySelector(".orchestrator-stop") && document.querySelectorAll(".conversation-message.assistant").length >= 1`));
      const successTask = 'Subagente sucesso ' + driver;
      await launch({ mode: 'background-subagent', parentId: autoParent.id, prompt: successTask });
      await waitFor(() => app.run(`[...document.querySelectorAll('.conversation-handoff')]
        .some(entry => entry.textContent.includes(${JSON.stringify(successTask)}))`), { attempts: 150 });
      await waitFor(() => app.run(`[...document.querySelectorAll('.conversation-message.assistant')]
        .some(entry => entry.textContent.includes(${JSON.stringify('Continuação automática concluída por ' + driver)}))`), { attempts: 150 });

      const failTask = 'subagent-fail-test ' + driver;
      await launch({ mode: 'background-subagent', parentId: autoParent.id, prompt: failTask });
      await waitFor(() => app.run(`[...document.querySelectorAll('.conversation-handoff')]
        .some(entry => entry.textContent.includes(${JSON.stringify(failTask)}) && entry.textContent.includes('saída 2'))`), { attempts: 150 });
      await waitFor(() => app.run(`[...document.querySelectorAll('.conversation-message.assistant')]
        .some(entry => entry.textContent.includes(${JSON.stringify('Falha do subagente informada ao usuário por ' + driver)}))`), { attempts: 150 });
      await waitFor(() => app.run('!document.querySelector(".orchestrator-stop")'));

      for (const [decision, allowed] of [['Negar', false], ['Permitir uma vez', true]]) {
        const filename = `handoff-test-child-${driver}-${allowed}.txt`;
        const target = path.join(autoParent.worktree?.path ?? alpha, filename);
        const command = 'write ' + filename;
        const child = await launch({ mode: 'background-subagent', parentId: autoParent.id,
          prompt: 'approval-test ' + JSON.stringify({ command }), subagentScope: { write: [filename] } });
        await waitFor(() => app.run(`document.querySelector('.conversation-approval')?.textContent.includes(${JSON.stringify(command)})`));
        await assert.rejects(fs.access(target), { code: 'ENOENT' });
        await app.run(`[...document.querySelectorAll('.conversation-approval button')]
          .find(button => button.textContent === ${JSON.stringify(decision)}).click()`);
        await waitFor(async () => (await readAgentMemory()).agents.find(agent => agent.id === child.id && agent.exitCode === 0));
        if (allowed) assert.equal(await fs.readFile(target, 'utf8'), 'approved');
        else await assert.rejects(fs.access(target), { code: 'ENOENT' });
        await waitFor(() => app.run('!document.querySelector(".conversation-approval, .orchestrator-stop")'));
      }

      const postHandoffFile = `handoff-test-auto-${driver}.txt`;
      const postHandoffPath = path.join(autoParent.worktree?.path ?? alpha, postHandoffFile);
      await assert.rejects(fs.access(postHandoffPath), { code: 'ENOENT' });
      const postHandoffCmd = 'write ' + postHandoffFile;
      await fill(composer, 'approval-test ' + JSON.stringify({ command: postHandoffCmd }));
      await sendChat();
      await waitFor(() => app.run(`document.querySelector('.conversation-approval')?.textContent.includes(${JSON.stringify(postHandoffCmd)})`));
      await app.run(`[...document.querySelectorAll('.conversation-approval button')]
        .find(button => button.textContent === 'Permitir uma vez').click()`);
      await waitFor(() => app.run(`[...document.querySelectorAll('.conversation-message.assistant')]
        .some(entry => entry.textContent.includes('Permission granted'))`));
      assert.equal(await fs.readFile(postHandoffPath, 'utf8'), 'approved');
    }
    for (const [source, target] of [['claude', 'codex'], ['codex', 'claude']]) {
      const task = 'provider-switch-work: ' + source;
      const handoff = 'Progresso revisado de ' + source;
      await app.run('document.querySelector(".switch button").click()');
      await chooseHarness(source);
      await fill('#session-task', task);
      await waitFor(() => app.run('document.querySelector(".launch .primary")?.disabled === false'));
      await app.run('document.querySelector(".launch .primary").click()');
      const original = await waitFor(async () => (await readAgentMemory()).agents.find(agent => agent.task === task && agent.nativeResume));
      await waitFor(async () => (await providerValue()) === source);
      await verifyProviderAlignment(source);
      await app.run(`window.arsenal.saveHandoff(${JSON.stringify(alpha)}, 'geral', '${original.id}', '${handoff}')`);
      await pasteImage();
      await fill(composer, 'Imagem do trabalho atual');
      await sendChat();
      await waitFor(() => app.run('document.querySelector(".conversation-queue")?.textContent.includes("Imagem do trabalho atual")'));
      await fill(composer, 'Meu rascunho de continuação');
      await app.run('document.querySelector(".autonomous-chat-toggle input").click()');
      await waitFor(() => app.run('document.querySelector(".autonomous-chat-toggle input").checked'));
      const failSwitch = path.join(fixtureBin, 'fail-provider-switch');
      await fs.writeFile(failSwitch, '');
      await fill(chatProvider, target, 'change');
      await waitFor(() => app.run('document.querySelector(".orchestrator-composer [role=status]")?.textContent.includes("Troca de provedor solicitada")'));
      assert.equal(await providerValue(), source);
      assert(!(await fixtureEvents()).some(event => event.name === target && event.value.providerSwitch));
      await fs.writeFile(path.join(fixtureBin, 'finish-provider-switch-' + source), '');
      await waitFor(() => app.run('document.querySelector(".orchestrator-composer [role=alert]")?.textContent.includes("não concluiu a transferência")'));
      assert.equal(await providerValue(), source);
      assert.equal((await readAgentMemory()).agents.find(agent => agent.id === original.id).driver, source);
      assert(await chatContains('Imagem analisada por ' + source));
      await fs.unlink(failSwitch);

      await fill(chatProvider, target, 'change');
      await waitFor(async () => (await providerValue()) === target &&
        await chatContains('Contexto transferido.') &&
        await app.run('!document.querySelector(".autonomous-chat-toggle input").checked'));
      const transferred = (await fixtureEvents()).filter(event => event.name === target && event.value.providerSwitch).at(-1).value;
      for (const expected of [task, handoff, 'Progresso registrado por ' + source, 'Imagem analisada por ' + source, projectNotes, 'PROJECT_RULE_MARKER']) {
        assert(transferred.prompt.includes(expected), expected);
      }
      assert.equal(transferred.images.length, 1);
      assert.equal(transferred.model, undefined);
      assert.equal(transferred.resumed, false);
      assert.equal(await app.run(`document.querySelector('${composer}').value`), 'Meu rascunho de continuação');
      assert(!(await chatContains('Context transferred to ' + target)));
      assert(await chatContains('Progresso registrado por ' + source));
      const switched = (await readAgentMemory()).agents.filter(agent => agent.task === task);
      assert.deepEqual(switched.map(({ id, driver, nativeResume }) => ({ id, driver, nativeResume })),
        [{ id: original.id, driver: target, nativeResume: true }]);
      await fill(composer, '');
      await app.run(`Array.from(document.querySelectorAll('.orchestrator-composer button')).find(button => button.textContent.trim() === 'Continuar tarefa').click()`);
      await waitFor(() => chatContains('Trabalho retomado por ' + target));
      const continuation = (await fixtureEvents()).filter(event => event.name === target && event.value.providerContinuation).at(-1).value;
      assert.equal(continuation.threadId, transferred.threadId);
      assert.equal(continuation.resumed, true);

      await verifyChatMcp(target, original);

      assert.deepEqual(await app.run(`Array.from(document.querySelector('${chatProvider}').options, option => option.value)`),
        ['claude', 'codex', 'antigravity']);
      await fill(composer, 'Rascunho para o Antigravity');
      await fs.writeFile(failSwitch, '');
      await fill(chatProvider, 'antigravity', 'change');
      await waitFor(() => app.run('document.querySelector(".orchestrator-composer [role=alert]")?.textContent.includes("não concluiu a transferência")'));
      assert.equal(await providerValue(), target);
      assert.equal((await readAgentMemory()).agents.find(agent => agent.id === original.id).driver, target);
      await fs.unlink(failSwitch);
      await fill(chatProvider, 'antigravity', 'change');
      await waitFor(async () => (await providerValue()) === 'antigravity' && await chatContains('Provedor alterado para Antigravity.'))
        .catch(async error => {
          const chatState = await app.run(`({
            provider: document.querySelector('${chatProvider}')?.value,
            composer: document.querySelector('.orchestrator-composer')?.textContent,
            recent: document.querySelector('.conversation-history')?.textContent.slice(-500),
          })`);
          const { output } = await app.run(`window.arsenal.readAgentArchive(${JSON.stringify(alpha)}, 'geral', '${original.id}')`);
          throw new Error(error.message + '\n' + JSON.stringify(chatState) + '\n' + output.slice(-2200), { cause: error });
        });
      await verifyProviderAlignment('antigravity');
      const agyEvents = (await fixtureEvents()).filter(event => event.name === 'antigravity');
      const agyTransfer = agyEvents.at(-1).value;
      assert.equal(agyTransfer.providerSwitch, true);
      assert(agyTransfer.prompt.includes(handoff));
      assert(agyTransfer.prompt.includes('Trabalho retomado por ' + target));
      assert.equal(agyTransfer.images[0].mimeType, 'image/png');
      assert.equal(await app.run(`document.querySelector('${composer}').value`), 'Rascunho para o Antigravity');
      assert.equal((await readAgentMemory()).agents.find(agent => agent.id === original.id).driver, 'antigravity');
      await fill(composer, '');
      await app.run(`Array.from(document.querySelectorAll('.orchestrator-composer button')).find(button => button.textContent.trim() === 'Continuar tarefa').click()`);
      await waitFor(() => chatContains('Trabalho retomado por antigravity'));
      const agyContinuation = (await fixtureEvents()).filter(event => event.name === 'antigravity').at(-1).value;
      assert.equal(agyContinuation.providerContinuation, true);
      assert.equal(agyContinuation.threadId, agyTransfer.threadId);
      await verifyChatMcp('antigravity', original);

      await fill(chatProvider, target, 'change');
      await waitFor(async () => (await providerValue()) === target);
      const returnTransfer = (await fixtureEvents()).filter(event => event.name === target && event.value.providerSwitch).at(-1).value;
      assert(returnTransfer.prompt.includes('Trabalho retomado por antigravity'));
      assert.equal(returnTransfer.images.length, 1);
      providerSwitches.push({ id: original.id, driver: target });
    }
    console.log('Claude, Codex e Antigravity: skills, aprovação de subagente e entrega de repasse via MCP.');
    console.log('Claude, Codex e Antigravity: troca no chat com fila, rascunho, histórico, imagens, falha recuperável e continuação.');
    await app.run('document.querySelector(".switch button").click()');
    await waitFor(() => app.run('Boolean(document.querySelector(".orchestrator-mode input"))'));
    await app.run('document.querySelector(".orchestrator-mode input").click()');
    await app.run('document.querySelector(".terminal-session-groups").style.maxWidth = "125px"');
    for (const provider of ['claude', 'codex']) {
      await chooseHarness(provider);
      await waitFor(() => app.run('!document.querySelector(".launch .primary")?.disabled'));
      await app.run('document.querySelector(".launch .primary").click()');
      await waitFor(() => app.run('Array.from(document.querySelectorAll(".terminal-actions button")).some(button => button.textContent.includes("Abrir no modo integrado"))'));
      await verifySessionTitle(app, '.terminal-session-groups', provider, 'Terminal interativo');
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
      assert(await app.run('document.querySelector("dialog.ui-confirm[open]").textContent.includes('
        + JSON.stringify(provider === 'claude' ? 'tentará continuar a conversa original' : 'buscará a conversa original') + ')'));
      await app.run('document.querySelectorAll("dialog.ui-confirm[open] button")[1].click()');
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
          await app.run('document.querySelector("dialog.ui-confirm[open] button.ui-danger").click()');
          await waitFor(() => app.run(`window.arsenal.snapshot().then(state => state.hiddenTerminals.includes(${JSON.stringify(id)}))`));
          await waitFor(() => app.run('Boolean(document.querySelector(".terminal-hidden-trigger"))'));
          await app.run('document.querySelector(".terminal-hidden-trigger").click()');
          await waitFor(() => app.run('Boolean(document.querySelector(".terminal-hidden-dialog"))'));
        }
        const selector = `${hidden ? '.terminal-hidden-dialog' : '.agent-tree'} .session-delete[aria-label$="${task}"]`;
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
    const histories = [];
    const titledConversations = [];
    for (const driver of ['claude', 'codex']) {
      const launch = options => app.run(`window.arsenal.launch(${JSON.stringify({ project: alpha, contextId: 'geral', driver, ...options })})`);
      const blank = await launch({ mode: 'interactive', integrated: true, prompt: '' });
      await verifySessionTitle(app, '.terminal-session-groups', driver, 'Nova conversa', false);
      const title = 'Verificar os títulos das sessões ' + driver;
      await app.run(`window.arsenal.sendPrompt(${JSON.stringify(blank.id)}, ${JSON.stringify(title + '\nDetalhes da tarefa')})`);
      await verifySessionTitle(app, '.terminal-session-groups', driver, title, false);
      await app.run(`window.arsenal.sendPrompt(${JSON.stringify(blank.id)}, 'Segunda mensagem')`);
      await verifySessionTitle(app, '.terminal-session-groups', driver, title, false);
      titledConversations.push({ driver, title });
      const parentTask = `history-pagination-check orquestrador ${driver}`;
      const parent = await launch({ mode: 'interactive', integrated: true, prompt: parentTask });
      await verifyChatHistory(app, parentTask);
      const workerTask = `history-pagination-check subagente ${driver}`;
      const worker = await launch({ mode: 'background-subagent', parentId: parent.id, prompt: workerTask });
      await verifyChatHistory(app, workerTask);
      await waitFor(async () => (await readAgentMemory()).agents.some(agent => agent.id === worker.id && agent.exitCode === 0));
      histories.push(parentTask, workerTask);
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
    await app.run('document.querySelectorAll(".switch button")[0].click()');
    const hiddenBatch = new Map();
    const batchTab = driver => `Array.from(document.querySelectorAll(".terminal-session-groups .terminal-tab")).find(tab => tab.textContent.includes("Ocultar em lote ${driver}"))`;
    const hiddenCount = count => waitFor(() => app.run(`document.querySelector(".terminal-hidden-trigger")?.textContent.trim() === "Ocultas (${count})"`));
    const openHidden = async () => {
      await app.run('document.querySelector(".terminal-hidden-trigger").click()');
      await waitFor(() => app.run('Boolean(document.querySelector(".terminal-hidden-dialog[open]"))'));
    };
    for (const driver of ['claude', 'codex']) {
      const task = `Ocultar em lote ${driver}`;
      await chooseHarness(driver);
      await fill('#session-task', task);
      await waitFor(() => app.run('!document.querySelector(".launch .primary")?.disabled'));
      await app.run('document.querySelector(".launch .primary").click()');
      await waitFor(() => app.run(`${batchTab(driver)}?.querySelector('[aria-pressed="true"]') && Boolean(document.querySelector(".conversation-approval"))`));
      const agent = await waitFor(async () => (await readAgentMemory()).agents.find(item => item.task === task));
      hiddenBatch.set(driver, agent.id);
      await app.run(`${batchTab(driver)}.querySelector(".terminal-tab-close").click()`);
      await waitFor(() => app.run(`!${batchTab(driver)}`));
    }
    await hiddenCount(2);
    assert(await app.run('Boolean(document.querySelector(".terminal-hidden-trigger .tab-dot.working"))'));
    await openHidden();
    assert(await app.run('document.activeElement.matches(".terminal-hidden-search input")'));
    assert.equal(await app.run('document.querySelectorAll(".terminal-hidden-dialog .terminal-hidden-open").length'), 2);
    assert.equal(await app.run('Boolean(document.querySelector(".terminal-hidden-purge"))'), false);
    await fill('.terminal-hidden-search input', 'codex');
    await waitFor(() => app.run('document.querySelectorAll(".terminal-hidden-dialog .terminal-hidden-open").length === 1 && document.querySelector(".terminal-hidden-batch button")?.textContent.includes("Restaurar filtradas (1)")'));
    await app.run('document.querySelector(".terminal-hidden-batch button").click()');
    await hiddenCount(1);
    assert(await app.run(`Boolean(${batchTab('codex')}) && !${batchTab('claude')}`));
    await app.run(`${batchTab('codex')}.querySelector(".terminal-tab-close").click()`);
    await hiddenCount(2);
    await openHidden();
    assert.equal(await app.run('document.querySelector(".terminal-hidden-search input").value'), '');
    await app.run('document.querySelector(".terminal-hidden-batch button").click()');
    await waitFor(() => app.run('!document.querySelector(".terminal-hidden-dialog") && !document.querySelector(".terminal-hidden-trigger")'));
    for (const driver of ['claude', 'codex']) {
      await app.run(`${batchTab(driver)}.querySelector(".terminal-tab-select").click()`);
      const end = 'Array.from(document.querySelectorAll(".terminal-actions button")).find(button => button.textContent.trim() === "Encerrar")';
      await waitFor(() => app.run(`Boolean(${end})`));
      await app.run(`${end}.click()`);
      await waitFor(() => app.run('Boolean(document.querySelector("dialog.ui-confirm[open] button.ui-danger"))'));
      await app.run('document.querySelector("dialog.ui-confirm[open] button.ui-danger").click()');
      await waitFor(() => app.run(`!${batchTab(driver)}`));
    }
    await hiddenCount(2);
    await openHidden();
    await waitFor(() => app.run('document.querySelector(".terminal-hidden-purge")?.textContent.includes("(2)")'));
    await app.run('document.querySelector(".terminal-hidden-purge").click()');
    await waitFor(() => app.run('document.querySelector(".session-delete-confirm")?.textContent === "Excluir 2"'));
    await first.main.run(`(() => {
      const handlers = process.mainModule.require('electron').ipcMain._invokeHandlers;
      const remove = handlers.get('agent:delete');
      handlers.set('agent:delete', (event, project, context, id) => {
        if (id !== ${JSON.stringify(hiddenBatch.get('codex'))}) return remove(event, project, context, id);
        handlers.set('agent:delete', remove);
        throw new Error('Falha simulada na exclusão em lote');
      });
    })()`);
    await app.run('document.querySelector(".session-delete-confirm").click()');
    await waitFor(() => app.run('document.querySelector(".session-delete-dialog [role=alert]")?.textContent.includes("Falha simulada na exclusão em lote") && document.querySelector(".session-delete-confirm")?.textContent === "Excluir 1"'));
    await hiddenCount(1);
    const partiallyPurged = (await readAgentMemory()).agents;
    assert(!partiallyPurged.some(agent => agent.id === hiddenBatch.get('claude')));
    assert(partiallyPurged.some(agent => agent.id === hiddenBatch.get('codex')));
    await app.run('document.querySelector(".session-delete-dialog .session-delete-confirm").click()');
    await waitFor(() => app.run('!document.querySelector(".session-delete-dialog") && !document.querySelector(".terminal-hidden-trigger")'));
    await app.run('localStorage.setItem("arsenal-terminal-layout", JSON.stringify({ placement: "overlay", height: 310 }))');
    await shutdown(first);
    const restarted = await open();
    assert.equal((await terminalSplit(restarted.app)).terminalHeight, 310);
    await installModelCatalog(restarted.main);
    const afterRestart = await readAgentMemory(restarted.app);
    for (const { id, driver } of providerSwitches) {
      assert.equal(afterRestart.agents.find(agent => agent.id === id).driver, driver);
      const connection = restarted.app;
      const identity = `${JSON.stringify(alpha)}, 'geral', '${id}'`;
      const chat = await connection.run(`window.arsenal.readConversation(${identity})`);
      assert(chat.entries.some(entry => entry.text === 'Trabalho retomado por ' + driver));
      for (const source of [delegationTargets[driver], delegationTargets.antigravity]) {
        assert(chat.entries.some(entry => entry.kind === 'handoff' && entry.text.includes('Documentação conferida por ' + source)));
      }
      const resumed = await connection.run(`window.arsenal.resumeAgent({ project: ${JSON.stringify(alpha)}, contextId: 'geral', id: '${id}', fresh: false })`);
      assert.equal(resumed.driver, driver);
      await connection.run(`window.arsenal.sendPrompt('${id}', 'Retomar trabalho após reiniciar')`);
      await waitFor(async () => (await connection.run(`window.arsenal.readConversation(${identity})`))
        .entries.filter(entry => entry.text === 'Trabalho retomado por ' + driver).length === 2);
    }
    assert(!afterRestart.agents.some(agent => [...hiddenBatch.values()].includes(agent.id)));
    console.log('Claude e Codex: abas ocultas, restauração filtrada e em lote, recuperação de falha de exclusão e persistência após reiniciar.');
    for (const { driver, title } of titledConversations) {
      await verifySessionTitle(restarted.app, '.terminal-session-groups', driver, title, false);
    }
    for (const id of usageSessions) {
      const chat = await restarted.app.run(`window.arsenal.readConversation(${JSON.stringify(alpha)}, 'geral', ${JSON.stringify(id)})`);
      assert.equal(chat.usage.total, 91);
      assert.equal(chat.usage.composition?.orchestrator?.total, 61);
      assert.equal(chat.usage.composition?.subagents?.total, 30);
    }
    for (const task of histories) await verifyChatHistory(restarted.app, task);
    console.log('Claude e Codex: histórico longo do orquestrador e dos subagentes consultado antes e após reiniciar.');
    for (const driver of ['claude', 'codex']) {
      const worker = afterRestart.agents.find(agent => agent.driver === driver && agent.task === 'Revisar a tarefa');
      const { model, effort, label } = workerModels[driver];
      assert.equal(worker.model, model || undefined);
      assert.equal(worker.effort, effort);
      if (driver === 'claude') assert.equal(worker.effective?.model, 'claude-sonnet-test');
      const selectWorker = `Array.from(document.querySelectorAll(".agent-children .agent-open")).find(button => button.textContent.includes(${JSON.stringify(label)}) && button.textContent.includes("Revisar a tarefa"))`;
      await waitFor(() => restarted.app.run(`Boolean(${selectWorker})`));
      await restarted.app.run(`${selectWorker}.click()`);
      await waitFor(() => restarted.app.run(`document.querySelector(${JSON.stringify(workerModelSelector)})?.textContent === ${JSON.stringify(label)}`));
      await verifyViewPosition(restarted.app, driver, '.archived-output');
      const chat = await restarted.app.run(`window.arsenal.readConversation(${JSON.stringify(alpha)}, 'geral', ${JSON.stringify(worker.id)})`);
      assert.equal(chat.running, false);
      assert.deepEqual(chat.entries.map(entry => entry.kind), ['user', 'tool', 'assistant']);
      assert.match(chat.entries.at(-1).text, /\*\*Revisão concluída\*\*/);
    }
    console.log('Claude e Codex: modelo e esforço nas abas, na árvore e nas conversas, inclusive após reiniciar.');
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
    for (const provider of ['claude', 'codex']) {
      await restarted.app.run(`(() => {
        document.querySelector('.switch button').click();
        document.querySelector('.orchestrator-mode input:not(:checked)')?.click();
        Array.from(document.querySelectorAll('.harness'))
          .find(button => button.textContent.toLowerCase().includes(${JSON.stringify(provider)})).click();
        const task = document.querySelector('#session-task');
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')
          .set.call(task, ${JSON.stringify('Verificar padrões da nova sessão autônoma ' + provider)});
        task.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await waitFor(() => restarted.app.run('!document.querySelector(".launch .primary")?.disabled'));
      await restarted.app.run('document.querySelector(".launch .primary").click()');
      await waitFor(() => restarted.app.run(`document.querySelector('.conversation-history')?.textContent.includes(${JSON.stringify('Launch defaults: ' + provider)}) &&
        !document.querySelector('.orchestrator-stop')`));
      await waitFor(() => restarted.app.run('document.querySelector(".autonomous-chat-toggle input[type=checkbox]")?.checked === false'));
      await restarted.app.run('document.querySelector(".autonomous-chat-toggle input[type=checkbox]").click()');
      await waitFor(() => restarted.app.run('document.querySelector(".autonomous-chat-toggle input[type=checkbox]")?.checked === true'));
      await restarted.app.run(`(() => {
        const input = document.querySelector('.orchestrator-composer textarea');
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')
          .set.call(input, ${JSON.stringify('approval-test ' + JSON.stringify({ command: 'echo ui-auto-' + provider, variant: 'extra' }))});
        input.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await waitFor(() => restarted.app.run('document.querySelector(".orchestrator-send")?.disabled === false'));
      await restarted.app.run('document.querySelector(".orchestrator-send").click()');
      await waitFor(() => restarted.app.run(`(() => {
        const history = document.querySelector('.conversation-history')?.textContent ?? '';
        return history.includes('modo autônomo') && history.includes('Permission granted')
          && !document.querySelector('.conversation-approval');
      })()`));
      await restarted.app.run('document.querySelector(".autonomous-chat-toggle input[type=checkbox]").click()');
      await waitFor(() => restarted.app.run('document.querySelector(".autonomous-chat-toggle input[type=checkbox]")?.checked === false'));
      await restarted.app.run(`(() => {
        const input = document.querySelector('.orchestrator-composer textarea');
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')
          .set.call(input, ${JSON.stringify('approval-test ' + JSON.stringify({ command: 'echo ui-manual-' + provider }))});
        input.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await waitFor(() => restarted.app.run('document.querySelector(".orchestrator-send")?.disabled === false'));
      await restarted.app.run('document.querySelector(".orchestrator-send").click()');
      await waitFor(() => restarted.app.run('Boolean(document.querySelector(".conversation-approval"))'));
      await restarted.app.run('Array.from(document.querySelectorAll(".conversation-approval button")).find(button => button.textContent === "Permitir uma vez").click()');
      await waitFor(() => restarted.app.run('!document.querySelector(".conversation-approval")'));
    }
    await verifyWorkflowUi(restarted.app, restarted.main);
    await shutdown(restarted);
    console.log('Claude e Codex: criação, seleção e acompanhamento visual do workflow.');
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
