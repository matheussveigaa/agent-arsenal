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
    await main.run("const ipc = process.mainModule.require('electron').ipcMain; ipc.removeHandler('harness:models'); ipc.handle('harness:models', (_, project, driver) => driver === 'codex' ? [{id:'gpt-6.2-sol',label:'Sol',isDefault:true,efforts:['low','high']},{id:'gpt-6-luna',label:'Luna',efforts:['low','medium']}] : [{id:'haiku',label:'Haiku',efforts:['low']}]); true");
    await main.run("process.mainModule.require('electron').dialog.showOpenDialog = async () => ({filePaths: " + JSON.stringify([alpha, beta]) + "}); true");
    await app.run('document.querySelector(".projects summary").click()');
    await app.run('document.querySelector(".projects-menu > button").click()');
    await waitFor(() => app.run('document.querySelector(".projects summary").textContent.includes("Alpha")'));
    const chooseHarness = name => app.run('Array.from(document.querySelectorAll(".harness")).find(button => button.textContent.toLowerCase().includes(' + JSON.stringify(name) + ')).click()');
    const fill = (selector, value) => app.run('(() => { const node = document.querySelector(' + JSON.stringify(selector) + '); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(node,' + JSON.stringify(value) + '); node.dispatchEvent(new Event("input",{bubbles:true})); })()');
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
      await fill('.orchestrator-composer textarea','Mensagem manual');
      await app.run('document.querySelector(".orchestrator-composer button[type=submit]").click()');
      await waitFor(() => app.run('document.querySelector(".conversation-history")?.textContent.includes(' + JSON.stringify('Manual reply from '+parent) + ')'));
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
    }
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
    await shutdown(first);
    console.log('Claude e Codex: diagnóstico, abas, rascunho, aprovação, fila, busca, repasse, rolagem, movimento reduzido e migração verificados.');
  } finally {
    try {
      if (activeConnection && running?.exitCode === null) await shutdown(activeConnection);
      else running?.kill();
    } finally {
      await fs.rm(temporary, { recursive: true, force: true, maxRetries: 5 });
    }
  }
})().then(() => process.exit(0)).catch(error => { console.error(error); process.exit(1); });
