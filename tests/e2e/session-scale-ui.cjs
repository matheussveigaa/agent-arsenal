const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const { windows, root, waitFor, client } = require('./helpers.cjs');

const ORCHESTRATORS = 120;
const FIRST_PAGE = 30;

(async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-scale-ui-'));
  const profile = path.join(temporary, 'profile');
  const alpha = path.join(temporary, 'Alpha');
  const beta = path.join(temporary, 'Beta');
  await Promise.all([profile, alpha, beta].map(folder => fs.mkdir(folder, { recursive: true })));

  // Semeia um projeto com muitas sessões salvas antes de abrir o app.
  const key = createHash('sha256').update(windows ? alpha.toLowerCase() : alpha).digest('hex');
  const sessions = path.join(profile, 'context-memory', key, 'contexts', 'geral', 'sessions');
  await fs.mkdir(sessions, { recursive: true });
  await fs.mkdir(path.join(profile, 'context-memory', key, 'contexts', 'geral', 'handoffs'), { recursive: true });
  await fs.writeFile(path.join(profile, 'context-memory', key, '.legacy-imported'), '1');
  const roots = Array.from({ length: ORCHESTRATORS }, () => randomUUID());
  const linked = [randomUUID(), randomUUID()];
  const records = [
    ...roots.map((id, index) => ({ id, mode: 'interactive', task: 'Orquestrador ' + index, index })),
    ...linked.map((id, index) => ({ id, mode: 'background-subagent', parentId: roots[ORCHESTRATORS - 1], task: 'Subagente ' + index, index: ORCHESTRATORS + index })),
  ];
  await Promise.all(records.map(async ({ index, ...record }) => {
    const base = { agent: 'Claude Code', driver: 'claude', exitCode: 0, endedAt: '2026-01-02T00:00:00.000Z',
      startedAt: new Date(2026, 0, 1, 0, 0, index).toISOString(), ...record };
    await fs.writeFile(path.join(sessions, record.id + '.json'), JSON.stringify(base));
    await fs.writeFile(path.join(sessions, record.id + '.log'), 'saída');
  }));
  await fs.writeFile(path.join(profile, 'projects.json'), JSON.stringify({
    selected: alpha, projects: [{ directory: alpha }, { directory: beta }],
  }));

  let processHandle;
  let app;
  let main;
  try {
    const logPath = path.join(temporary, 'app.log');
    const log = await fs.open(logPath, 'w');
    const executable = path.join(root, 'release', windows ? 'win-unpacked/Agent Arsenal.exe' : 'linux-unpacked/agent-arsenal');
    const args = ['--no-sandbox', '--disable-gpu', '--inspect=0', '--remote-debugging-port=0', '--user-data-dir=' + profile];
    const env = { ...process.env, CODEX_HOME: path.join(temporary, 'codex-home'), CLAUDE_CONFIG_DIR: path.join(temporary, 'claude-home') };
    processHandle = spawn(windows ? executable : 'xvfb-run', windows ? args : ['-a', executable, ...args],
      { cwd: root, env, windowsHide: true, stdio: ['ignore', log.fd, log.fd] });
    await log.close();

    const inspect = await waitFor(async () => (await fs.readFile(logPath, 'utf8')).match(/ws:\/\/127\.0\.0\.1:\d+\/[^\s]+/)?.[0]);
    main = await waitFor(() => client(inspect));
    const port = await waitFor(async () => (await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
    const target = await waitFor(async () => (await (await fetch('http://127.0.0.1:' + port + '/json/list')).json()).find(item => item.url.includes('dist/index.html')));
    app = await client(target.webSocketDebuggerUrl);
    if (windows) await main.run(`process.mainModule.require('electron').BrowserWindow.getAllWindows().forEach(w => w.webContents.setBackgroundThrottling(false)); true`);

    // 1. A lista de sessões abre paginada e revela o restante sob demanda.
    await waitFor(() => app.run('document.querySelectorAll(".agent-tree .agent-branch").length > 0'));
    assert.equal(await app.run('document.querySelectorAll(".agent-tree .agent-branch").length'), FIRST_PAGE);
    const more = await app.run(`(() => {
      const button = document.querySelector('.agent-tree .ui-paged-more button');
      return button ? { text: button.textContent.trim(), label: button.getAttribute('aria-label') } : null;
    })()`);
    assert.match(more.text, /Mostrar mais \(\d+ restantes\)/);
    assert.match(more.label, /Restam \d+/);
    await app.run('document.querySelector(".agent-tree .ui-paged-more button").click()');
    await waitFor(() => app.run(`document.querySelectorAll(".agent-tree .agent-branch").length === ${FIRST_PAGE * 2}`));

    // 2. Trocar de projeto mostra um overlay acessível até o novo projeto carregar.
    await app.run(`(() => {
      window.__overlay = { seen: false, label: '', busy: '' };
      new MutationObserver(() => {
        const overlay = document.querySelector('.ui-loading-overlay');
        if (overlay) window.__overlay = { seen: true, label: overlay.getAttribute('role') + ':' + overlay.textContent, busy: overlay.getAttribute('aria-busy') };
      }).observe(document.body, { childList: true, subtree: true });
      return true;
    })()`);
    await app.run('document.querySelector(".projects summary").click()');
    await app.run(`Array.from(document.querySelectorAll('.project-choice')).find(item => item.textContent.includes('Beta')).click()`);
    await waitFor(() => app.run('document.querySelector(".projects summary")?.textContent.includes("Beta")'));
    await waitFor(() => app.run('!document.querySelector(".ui-loading-overlay")'));
    const overlay = await app.run('window.__overlay');
    assert.equal(overlay.seen, true, 'overlay de carregamento apareceu na troca de projeto');
    assert.match(overlay.label, /^status:.*Trocando de projeto/);
    assert.equal(overlay.busy, 'true');

    // 3. Voltar ao projeto com sessões e excluir o orquestrador junto com os subagentes vinculados.
    await app.run('document.querySelector(".projects summary").click()');
    await app.run(`Array.from(document.querySelectorAll('.project-choice')).find(item => item.textContent.includes('Alpha')).click()`);
    await waitFor(() => app.run('document.querySelectorAll(".agent-tree .agent-branch").length > 0'));
    const parentRow = `document.querySelector('.agent-tree .agent-branch .agent-root .session-delete[aria-label*="Orquestrador ${ORCHESTRATORS - 1}"]')`;
    await app.run(`${parentRow}.click()`);
    await waitFor(() => app.run('Boolean(document.querySelector(".session-delete-dialog[open]"))'));
    const checkbox = await app.run(`(() => {
      const input = document.querySelector('.session-delete-dialog .ui-checkbox input[type="checkbox"]');
      const label = document.querySelector('.session-delete-dialog .ui-checkbox label');
      return input ? { checked: input.checked, label: label.textContent, labelled: label.htmlFor === input.id } : null;
    })()`);
    assert.deepEqual(checkbox, { checked: false, label: 'Excluir também os 2 subagentes vinculados', labelled: true });
    await app.run('document.querySelector(".session-delete-dialog .ui-checkbox input").click()');
    await app.run('document.querySelector(".session-delete-dialog .session-delete-confirm").click()');
    await waitFor(() => app.run('!document.querySelector(".session-delete-dialog[open]")'));
    await waitFor(async () => {
      const left = await Promise.all([roots[ORCHESTRATORS - 1], ...linked].map(id => fs.access(path.join(sessions, id + '.json')).then(() => true, () => false)));
      return left.every(exists => !exists);
    });
    assert.equal(await fs.access(path.join(sessions, roots[0] + '.json')).then(() => true, () => false), true, 'outras sessões permanecem');

    console.log('Lista paginada, overlay de troca de projeto e exclusão em cascata de subagentes verificados na interface.');
  } finally {
    app?.close();
    main?.close();
    if (processHandle && processHandle.exitCode === null) processHandle.kill();
    await fs.rm(temporary, { recursive: true, force: true, maxRetries: 5 });
  }
})().then(() => process.exit(0)).catch(error => { console.error(error); process.exit(1); });
