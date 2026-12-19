const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { pause, waitFor, client } = require('./helpers.cjs');

(async () => {
  const root = path.resolve(__dirname, '..', '..');
  const windows = process.platform === 'win32';
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-persistence-'));
  const profile = path.join(temporary, 'profile');
  const alpha = path.join(temporary, 'Alpha');
  const beta = path.join(temporary, 'Beta');
  const fixtureBin = path.join(temporary, 'bin');
  await Promise.all([profile, alpha, beta, fixtureBin].map(folder => fs.mkdir(folder)));
  const codexStub = [
    'const readline = require("node:readline");',
    'const args = process.argv.slice(2);',
    'const send = v => console.log(JSON.stringify(v));',
    'const threadId = "12345678-1234-1234-1234-123456789abc";',
    'if (args.includes("app-server")) {',
    '  readline.createInterface({ input: process.stdin }).on("line", line => {',
    '    const msg = JSON.parse(line);',
    '    if (msg.method === "initialize") send({ id: msg.id, result: {} });',
    '    else if (msg.method === "thread/start" || msg.method === "thread/resume") send({ id: msg.id, result: { thread: { id: threadId }, model: msg.params?.model } });',
    '    else if (msg.method === "thread/read") send({ id: msg.id, result: { thread: { id: msg.params?.threadId || threadId } } });',
    '    else if (msg.method === "account/rateLimits/read") send({ id: msg.id, result: { rateLimits: {} } });',
    '    else if (msg.method === "turn/start") {',
    '      send({ id: msg.id, result: { turn: { id: "t1" } } });',
    '      send({ method: "item/completed", params: { threadId, turnId: "t1", item: { type: "agentMessage", text: "Persistent worker result" } } });',
    '      send({ method: "turn/completed", params: { threadId, turn: { id: "t1", status: "completed" } } });',
    '    }',
    '  });',
    '} else {',
    '  send({ type: "thread.started", thread_id: threadId });',
    '  send({ type: "item.completed", item: { type: "agent_message", text: "Persistent worker result" } });',
    '}',
  ].join('\n') + '\n';
  if (windows) {
    const claudeEntry = path.join(fixtureBin, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js');
    const codexEntry = path.join(fixtureBin, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    await Promise.all([claudeEntry, codexEntry].map(file => fs.mkdir(path.dirname(file), { recursive: true })));
    await fs.writeFile(claudeEntry, 'console.log("CLAUDE_ARGS:", process.argv.slice(2).join(" ")); setInterval(() => {}, 50000);\n');
    await fs.writeFile(codexEntry, codexStub);
    await fs.writeFile(path.join(fixtureBin, 'claude.cmd'), '@echo off\r\n');
    await fs.writeFile(path.join(fixtureBin, 'codex.cmd'), '@echo off\r\n');
  } else {
    await fs.writeFile(path.join(fixtureBin, 'claude'), '#!/bin/sh\nprintf "CLAUDE_ARGS: %s\\n" "$*"\nexec sleep 50\n', { mode: 0o755 });
    const codexScript = path.join(fixtureBin, 'codex-stub.cjs');
    await fs.writeFile(codexScript, codexStub);
    await fs.writeFile(path.join(fixtureBin, 'codex'), `#!/bin/sh\nexec "${process.execPath}" "${codexScript}" "$@"\n`, { mode: 0o755 });
  }
  let running;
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
    if (windows) await main.run(`process.mainModule.require('electron').BrowserWindow.getAllWindows().forEach(w => w.webContents.setBackgroundThrottling(false)); true`);
    await waitFor(() => app.run('Boolean(document.querySelector(".projects"))'));
    return { app, main, processHandle };
  }

  async function shutdown({ app, main, processHandle }) {
    const ended = new Promise(resolve => processHandle.once('exit', resolve));
    await main.run("setTimeout(() => process.mainModule.require('electron').app.quit(), 100); true");
    app.close();
    main.close();
    await ended;
    running = undefined;
  }

  try {
    const first = await open();
    const { app, main } = first;
    await main.run("const ipc = process.mainModule.require('electron').ipcMain; ipc.removeHandler('harness:models'); ipc.handle('harness:models', (_, project, driver) => driver === 'codex' ? [{id:'gpt-6.2-sol',label:'Sol',isDefault:true,efforts:['low','high']},{id:'gpt-6-luna',label:'Luna',efforts:['low','medium']}] : [{id:'haiku',label:'Haiku',efforts:['low']}]); true");
    await main.run("process.mainModule.require('electron').dialog.showOpenDialog = async () => ({filePaths: " + JSON.stringify([alpha, beta]) + "}); true");
    await app.run('document.querySelector(".projects summary").click()');
    await app.run('document.querySelector(".projects-menu > button").click()');
    await waitFor(() => app.run('document.querySelector(".projects summary").textContent.includes("Alpha")'));
    await waitFor(() => app.run('!document.querySelector(".launch .primary")?.disabled'));
    await app.run('document.querySelector(".launch .primary").click()');
    await waitFor(() => app.run('Boolean(document.querySelector(".agent-root-label button"))'));
    await app.run('document.querySelector(".agent-root-label button").click()');
    await waitFor(() => app.run('Boolean(document.querySelector("#parent-agent")?.value)'));
    await app.run('Array.from(document.querySelectorAll(".harness")).find(button => button.textContent.includes("Codex")).click()');
    await app.run('(() => { const task = document.querySelector("#session-task"); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(task, "Liste os arquivos do README"); task.dispatchEvent(new Event("input", { bubbles: true })); })()');
    await waitFor(() => app.run('document.querySelector("#session-model")?.value === "gpt-6-luna" && document.querySelector("#session-effort")?.value === "low"'));
    await app.run('(() => { const select = document.querySelector("#session-effort"); select.value = "medium"; select.dispatchEvent(new Event("change", {bubbles:true})); })()');
    await waitFor(() => app.run('document.querySelector("#session-effort")?.value === "medium" && !document.querySelector(".model-toolbar input").checked'));
    await waitFor(() => app.run('!document.querySelector(".launch .primary")?.disabled'));
    await app.run('document.querySelector(".launch .primary").click()');
    await waitFor(() => app.run('document.querySelector(".context-runs")?.textContent.includes("Persistent worker result")'));
    await waitFor(() => app.run('document.querySelector(".agent-children .agent-open")?.textContent.includes("gpt-6-luna") && document.querySelector(".agent-children .agent-open")?.textContent.includes("medium")'));
    assert.equal(await app.run('document.querySelector(".terminal-head h2 span").textContent'), '1');
    assert.equal(await app.run('document.querySelectorAll(".terminal-session-groups .terminal-tab-select").length'), 1);
    const closeMetrics = await app.run(`(() => {
      const btn = document.querySelector('.terminal-session-groups .terminal-tab-close');
      const svg = btn?.querySelector('svg');
      const style = btn ? getComputedStyle(btn) : null;
      const rect = svg ? svg.getBoundingClientRect() : null;
      return { paddingLeft: style?.paddingLeft, paddingRight: style?.paddingRight, width: rect?.width ?? 0, height: rect?.height ?? 0 };
    })()`);
    assert.equal(closeMetrics.paddingLeft, '0px');
    assert.equal(closeMetrics.paddingRight, '0px');
    assert.ok(closeMetrics.width >= 12 && closeMetrics.height >= 12, `ícone de fechar aba ficou esmagado: ${JSON.stringify(closeMetrics)}`);
    assert.equal(await app.run('document.querySelector(".terminal-session-members button[aria-pressed=true] .terminal-session-task").textContent'), 'Liste os arquivos do README');
    await app.run('document.querySelector(".terminal-session-members button").click()');
    assert.equal(await app.run('document.querySelector(".terminal-session-members button[aria-pressed=true]").textContent'), 'Orquestrador');
    await app.run('document.querySelector(".switch button").click()');
    await app.run('document.querySelector(".harnesses .harness").click()');
    await app.run('document.querySelector(".launch .primary").click()');
    await waitFor(() => app.run('document.querySelector(".terminal-head h2 span").textContent === "2"'));
    assert.equal(await app.run('document.querySelectorAll(".terminal-session-members button[aria-pressed]").length'), 0);
    await app.run('document.querySelector(".terminal-session-groups button").click()');
    assert.equal(await app.run('document.querySelectorAll(".terminal-session-members button[aria-pressed]").length'), 2);
    await app.run('document.querySelector(".terminal-session-members .terminal-tab-select").click()');
    assert(await app.run('Array.from(document.querySelectorAll(".terminal-session-groups button[aria-pressed=true] .terminal-branch-count")).some(badge => badge.textContent.trim() === "1 subagente")'));


    await app.run('document.querySelector(".projects summary").click()');
    await app.run('Array.from(document.querySelectorAll(".project-choice")).find(button => button.textContent.includes("Beta")).click()');
    await waitFor(() => app.run('document.querySelector(".projects summary").textContent.includes("Beta")'));
    await waitFor(() => app.run('Boolean(document.querySelector(".context-memory")) && !document.querySelector(".agent-open")'));
    await app.run('document.querySelector(".projects summary").click()');
    await app.run('Array.from(document.querySelectorAll(".project-choice")).find(button => button.textContent.includes("Alpha")).click()');
    await waitFor(() => app.run('Boolean(document.querySelector(".agent-children .agent-open"))'));
    await app.run('document.querySelector(".agent-children .agent-open").click()');
    await waitFor(async () => Boolean(JSON.parse(await fs.readFile(path.join(profile, 'projects.json'), 'utf8')).projects.find(item => item.directory === alpha).agentId));
    const context = await app.run(`window.arsenal.readContext(${JSON.stringify(alpha)}, 'geral')`);
    const worker = context.agents.find(agent => agent.task === 'Liste os arquivos do README');
    const parent = `${JSON.stringify(alpha)}, 'geral', ${JSON.stringify(worker.parentId)}`;
    const persistedReport = browser => browser.run(`window.arsenal.readConversation(${parent})
      .then(chat => chat.entries.some(entry => entry.kind === 'handoff' && entry.text.includes('Persistent worker result')))`);
    await waitFor(() => persistedReport(app));
    await waitFor(() => app.run(`window.arsenal.readAgentArchive(${parent})
      .then(archive => archive.output.includes('CLAUDE_ARGS'))`));
    await app.run(`window.arsenal.sendPrompt(${JSON.stringify(worker.parentId)}, 'Retomar no terminal')`);
    await shutdown(first);
    await fs.unlink(path.join(context.location, 'sessions', worker.id + '.chat.json'));

    const second = await open();
    const restored = second.app;
    assert.equal(await persistedReport(restored), true);
    await waitFor(() => restored.run('document.querySelector(".projects summary").textContent.includes("Alpha") && document.querySelectorAll(".project-choice").length === 2'));
    await waitFor(() => restored.run('document.querySelector(".conversation-message.assistant")?.textContent.includes("Persistent worker result")'));
    assert.equal(await restored.run('Boolean(document.querySelector(".orchestrator-composer"))'), false);
    await restored.run('document.querySelectorAll(".conversation-views button")[1].click()');
    await waitFor(() => restored.run('document.querySelector(".archived-output")?.textContent.includes("Persistent worker result")'));
    await restored.run('document.querySelector(".archived-output .terminal-find").click()');
    await restored.run(`(() => {
      const input = document.querySelector('.archived-output .terminal-search input');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'persistent worker');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    assert.equal(await restored.run('document.querySelector(".archived-output mark")?.textContent'), 'Persistent worker');
    await restored.run('document.querySelector(".terminal-session-members button").click()');
    const orchestrator = '[aria-label="Orquestrador integrado"] .conversation-views button';
    await waitFor(() => restored.run(`Boolean(document.querySelector(${JSON.stringify(orchestrator)}))`));
    await restored.run(`document.querySelectorAll(${JSON.stringify(orchestrator)})[1].click()`);
    await waitFor(() => restored.run('document.querySelector(".archived-output")?.textContent.includes("CLAUDE_ARGS")'));
    assert.equal(await restored.run('document.querySelector(".terminal-head h2 span").textContent'), "2");
    await restored.run('Array.from(document.querySelectorAll(".terminal-actions button")).find(button => button.textContent.startsWith("Reabrir com")).click()');
    await waitFor(() => restored.run('Boolean(document.querySelector(".agent-root-label button"))'));
    await waitFor(async () => {
      const state = JSON.parse(await fs.readFile(path.join(profile, 'projects.json'), 'utf8'));
      const selected = state.projects.find(item => item.directory === alpha);
      return Boolean(selected?.agentId);
    });
    assert.deepEqual(await fs.readdir(alpha), []);
    assert.deepEqual(await fs.readdir(beta), []);
    await shutdown(second);
    console.log('Packaged UI: grouped terminals, orchestrator-only count, per-group navigation and restart passed.');
  } finally {
    if (running && running.exitCode === null && running.signalCode === null) {
      const ended = new Promise(resolve => running.once('exit', resolve));
      running.kill();
      await ended;
    }
    await fs.rm(temporary, { recursive: true, force: true, maxRetries: 5 });
  }
})().then(() => process.exit(0)).catch(error => { console.error(error); process.exit(1); });
