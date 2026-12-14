const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const { windows, root, pause, waitFor, client } = require('./helpers.cjs');

const execFileAsync = promisify(execFile);

const mockCliSource = `
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const name = path.basename(process.argv[1]);
const args = process.argv.slice(2);
const send = obj => console.log(JSON.stringify(obj));

if (args[0] === '--version') {
  console.log(name + ' mock 1.0.0');
  process.exit(0);
}
if (args.includes('auth') && args.includes('status')) {
  send({ loggedIn: true });
  process.exit(0);
}
if (args.includes('login') && args.includes('status')) {
  process.exit(1);
}

function handlePrompt(prompt) {
  if (/^e2e-turn-3$/m.test(prompt)) {
    return prompt.includes('Aviso de restauração de arquivos') ? 'Ciente da restauracao' : 'Sem aviso';
  }
  if (/^e2e-turn-1$/m.test(prompt)) {
    fs.writeFileSync('app.txt', 'v2-turn-1\\n', 'utf8');
    return 'Turno 1 aplicado';
  }
  if (/^e2e-turn-2$/m.test(prompt)) {
    fs.writeFileSync('app.txt', 'v3-turn-2\\n', 'utf8');
    fs.writeFileSync('feature.txt', 'criado no turno 2\\n', 'utf8');
    return 'Turno 2 aplicado';
  }
  return 'ok';
}

const sessionId = '87654321-1234-1234-1234-123456789abc';
if (args.includes('--input-format')) {
  readline.createInterface({ input: process.stdin }).on('line', line => {
    const msg = JSON.parse(line);
    if (msg.type === 'control_request' && msg.request?.subtype === 'initialize') {
      send({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: msg.request_id,
          response: {
            models: [{ value: 'default', displayName: 'Default', resolvedModel: 'claude-sonnet-test', supportedEffortLevels: ['medium'] }],
          },
        },
      });
    } else if (msg.type === 'control_request' && msg.request?.subtype === 'get_usage') {
      send({ type: 'control_response', response: { subtype: 'error', request_id: msg.request_id, error: 'unused' } });
    } else if (msg.type === 'user') {
      const content = msg.message.content;
      const prompt = typeof content === 'string' ? content : content[0].text;
      const reply = handlePrompt(prompt);
      send({ type: 'system', subtype: 'init', session_id: sessionId, model: 'claude-sonnet-test' });
      send({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: reply }] } });
      send({ type: 'result', result: reply });
    }
  });
} else {
  const reply = handlePrompt(args.at(-1) || '');
  send({ type: 'system', subtype: 'init', session_id: sessionId, model: 'claude-sonnet-test' });
  send({ type: 'result', result: reply });
}
`;

async function git(cwd, ...args) {
  const { stdout } = await execFileAsync('git', ['-c', 'safe.directory=*', ...args], { cwd, encoding: 'utf8', windowsHide: true });
  return stdout.trim();
}

async function launchApp({ executable, profile, project, fixtureBin, logPath }) {
  await fs.rm(path.join(profile, 'DevToolsActivePort'), { force: true }).catch(() => {});
  const log = await fs.open(logPath, 'w');
  const args = ['--no-sandbox', '--disable-gpu', '--inspect=0', '--remote-debugging-port=0', '--user-data-dir=' + profile];
  const env = { ...process.env };
  const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path') ?? 'PATH';
  env[pathKey] = fixtureBin + path.delimiter + (windows ? env[pathKey] : '/usr/local/bin:/usr/bin:/bin');
  const processHandle = spawn(windows ? executable : 'xvfb-run', windows ? args : ['-a', executable, ...args], {
    cwd: root,
    env,
    windowsHide: true,
    stdio: ['ignore', log.fd, log.fd],
  });
  await log.close();

  const inspect = await waitFor(async () => (await fs.readFile(logPath, 'utf8')).match(/ws:\/\/127\.0\.0\.1:\d+\/[^\s]+/)?.[0]);
  const main = await waitFor(() => client(inspect));
  const port = await waitFor(async () => (await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
  const target = await waitFor(async () => (await (await fetch('http://127.0.0.1:' + port + '/json/list')).json()).find(item => item.url.includes('dist/index.html')));
  const app = await client(target.webSocketDebuggerUrl);
  if (windows) {
    await main.run(`process.mainModule.require('electron').BrowserWindow.getAllWindows().forEach(w => w.webContents.setBackgroundThrottling(false)); true`);
  }
  await main.run(`(() => {
    const electron = process.mainModule.require('electron');
    electron.dialog.showOpenDialog = async () => ({ filePaths: [${JSON.stringify(project)}] });
    return true;
  })()`);
  await waitFor(() => app.run('Boolean(document.querySelector(".projects"))'));
  return { processHandle, main, app };
}

async function closeApp(handle) {
  if (!handle) return;
  try { await handle.main.run('process.mainModule.require("electron").app.quit(); true'); } catch {}
  handle.app?.close();
  handle.main?.close();
  await new Promise(resolve => {
    if (handle.processHandle.exitCode !== null) return resolve();
    handle.processHandle.once('exit', resolve);
    setTimeout(() => {
      try { handle.processHandle.kill(); } catch {}
      resolve();
    }, 4000);
  });
}

(async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-turn-restore-ui-'));
  const profile = path.join(temporary, 'profile');
  const project = path.join(temporary, 'Projeto');
  const fixtureBin = path.join(temporary, 'bin');
  await Promise.all([profile, project, fixtureBin].map(dir => fs.mkdir(dir, { recursive: true })));

  // Repositório Git com commit inicial e edição local não commitada
  await git(project, 'init');
  await git(project, 'config', 'user.email', 'e2e@example.com');
  await git(project, 'config', 'user.name', 'E2E User');
  await fs.writeFile(path.join(project, 'app.txt'), 'v0-commit\n', 'utf8');
  await git(project, 'add', '.');
  await git(project, 'commit', '-m', 'init');
  await fs.writeFile(path.join(project, 'app.txt'), 'v1-local-uncommitted\n', 'utf8');
  await fs.writeFile(path.join(project, 'notes-local.txt'), 'edicao-local-inicial\n', 'utf8');
  const headBefore = await git(project, 'rev-parse', 'HEAD');

  const program = path.join(fixtureBin, 'claude');
  await fs.writeFile(program, mockCliSource, { mode: 0o755 });
  if (windows) {
    const entry = path.join(fixtureBin, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js');
    await fs.mkdir(path.dirname(entry), { recursive: true });
    await fs.writeFile(entry, `process.argv[1] = ${JSON.stringify(program)}; require(process.argv[1]);\n`, 'utf8');
    await fs.writeFile(program + '.cmd', '@echo off\r\n', 'utf8');
  }

  const executable = path.join(root, 'release', windows ? 'win-unpacked/Agent Arsenal.exe' : 'linux-unpacked/agent-arsenal');
  let session1;
  let session2;
  try {
    session1 = await launchApp({ executable, profile, project, fixtureBin, logPath: path.join(temporary, 'app1.log') });
    const fill = (app, selector, value) => app.run(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);

    await session1.app.run('document.querySelector(".projects summary").click()');
    await session1.app.run('document.querySelector(".projects-menu > button").click()');
    await waitFor(() => session1.app.run('document.querySelector(".projects summary")?.textContent.includes("Projeto")'));

    // Lança orquestrador integrado
    await session1.app.run(`(() => {
      document.querySelector('.switch button').click();
      document.querySelector('.orchestrator-mode input:not(:checked)')?.click();
      Array.from(document.querySelectorAll('.harness')).find(b => b.textContent.toLowerCase().includes('claude')).click();
    })()`);
    await waitFor(() => session1.app.run('!document.querySelector(".launch .primary")?.disabled'));
    await session1.app.run('document.querySelector(".launch .primary").click()');
    await waitFor(() => session1.app.run(`Boolean(document.querySelector('.orchestrator-composer textarea'))`));

    // Turno 1
    await fill(session1.app, '.orchestrator-composer textarea', 'e2e-turn-1');
    await session1.app.run('document.querySelector(".orchestrator-send").click()');
    await waitFor(() => session1.app.run(`Array.from(document.querySelectorAll('.conversation-message.assistant')).some(m => m.textContent.includes('Turno 1 aplicado'))`));
    assert.equal(await fs.readFile(path.join(project, 'app.txt'), 'utf8'), 'v2-turn-1\n');

    // Turno 2
    await fill(session1.app, '.orchestrator-composer textarea', 'e2e-turn-2');
    await session1.app.run('document.querySelector(".orchestrator-send").click()');
    await waitFor(() => session1.app.run(`Array.from(document.querySelectorAll('.conversation-message.assistant')).some(m => m.textContent.includes('Turno 2 aplicado'))`));
    assert.equal(await fs.readFile(path.join(project, 'app.txt'), 'utf8'), 'v3-turn-2\n');
    assert.equal(await fs.readFile(path.join(project, 'feature.txt'), 'utf8'), 'criado no turno 2\n');

    // Fecha o app e edita manualmente um dos arquivos antes de reiniciar
    await closeApp(session1);
    session1 = null;
    await fs.writeFile(path.join(project, 'feature.txt'), 'editado-manualmente\n', 'utf8');

    // Reinicia o app com o mesmo profile
    session2 = await launchApp({ executable, profile, project, fixtureBin, logPath: path.join(temporary, 'app2.log') });
    await waitFor(() => session2.app.run(`document.querySelectorAll('.terminal-tab-select').length > 0`));
    await session2.app.run(`document.querySelector('.terminal-tab-select')?.click()`);
    await waitFor(() => session2.app.run(`document.querySelectorAll('.conversation-message.user .conversation-restore-btn').length === 2`));
    assert.equal(await session2.app.run(`document.querySelectorAll('.conversation-message.assistant .conversation-restore-btn').length`), 2);

    // Pré-visualiza restauração para antes do 2º turno
    await session2.app.run(`document.querySelectorAll('.conversation-message.user .conversation-restore-btn')[1].click()`);
    await waitFor(() => session2.app.run(`Boolean(document.querySelector('dialog[open].restore-checkpoint-modal .restore-checkpoint-files'))`));

    const modalInfo = await session2.app.run(`(() => {
      const dialog = document.querySelector('dialog[open].restore-checkpoint-modal');
      const rows = Array.from(dialog.querySelectorAll('.restore-file-row'));
      return {
        isGit: dialog.textContent.includes('Repositório Git'),
        hasConflictAlert: Boolean(dialog.querySelector('.restore-checkpoint-conflict-alert')),
        files: rows.map(r => ({
          path: r.querySelector('.activity-path')?.textContent,
          badges: Array.from(r.querySelectorAll('.restore-file-badge')).map(b => b.textContent),
        })),
      };
    })()`);
    assert.equal(modalInfo.isGit, true);
    assert.equal(modalInfo.hasConflictAlert, true);
    assert.equal(modalInfo.files.some(f => f.path === 'app.txt' && f.badges.includes('Reverter')), true);
    assert.equal(modalInfo.files.some(f => f.path === 'feature.txt' && f.badges.includes('Remover') && f.badges.some(b => b.includes('Conflito'))), true);
    assert.equal(modalInfo.files.some(f => f.path === 'notes-local.txt'), false);

    // Expande diff de app.txt e verifica linhas de diff
    await session2.app.run(`document.querySelector('dialog[open].restore-checkpoint-modal .restore-file-details summary').click()`);
    await waitFor(() => session2.app.run(`document.querySelectorAll('dialog[open].restore-checkpoint-modal .diff-line').length > 0`));

    // Cancela sem perder arquivos
    await session2.app.run(`Array.from(document.querySelectorAll('dialog[open].restore-checkpoint-modal footer button')).find(b => b.textContent === 'Cancelar').click()`);
    await waitFor(() => session2.app.run(`!document.querySelector('dialog[open].restore-checkpoint-modal')`));
    assert.equal(await fs.readFile(path.join(project, 'feature.txt'), 'utf8'), 'editado-manualmente\n');
    assert.equal(await fs.readFile(path.join(project, 'app.txt'), 'utf8'), 'v3-turn-2\n');

    // Abre novamente e restaura para antes do 2º turno
    await session2.app.run(`document.querySelectorAll('.conversation-message.user .conversation-restore-btn')[1].click()`);
    await waitFor(() => session2.app.run(`Boolean(document.querySelector('dialog[open].restore-checkpoint-modal .restore-checkpoint-files'))`));
    await session2.app.run(`Array.from(document.querySelectorAll('dialog[open].restore-checkpoint-modal footer button')).find(b => b.textContent === 'Restaurar').click()`);
    await waitFor(() => session2.app.run(`!document.querySelector('dialog[open].restore-checkpoint-modal')`));
    await waitFor(() => session2.app.run(`Array.from(document.querySelectorAll('.conversation-note.notice')).some(n => n.textContent.includes('Arquivos restaurados'))`));

    assert.equal(await fs.readFile(path.join(project, 'app.txt'), 'utf8'), 'v2-turn-1\n');
    await assert.rejects(fs.stat(path.join(project, 'feature.txt')));
    assert.equal(await fs.readFile(path.join(project, 'notes-local.txt'), 'utf8'), 'edicao-local-inicial\n');

    // Restaura para antes do 1º turno -> volta para edição local pré-tarefa
    await session2.app.run(`document.querySelectorAll('.conversation-message.user .conversation-restore-btn')[0].click()`);
    await waitFor(() => session2.app.run(`Boolean(document.querySelector('dialog[open].restore-checkpoint-modal .restore-checkpoint-files'))`));
    await session2.app.run(`Array.from(document.querySelectorAll('dialog[open].restore-checkpoint-modal footer button')).find(b => b.textContent === 'Restaurar').click()`);
    await waitFor(() => session2.app.run(`!document.querySelector('dialog[open].restore-checkpoint-modal')`));
    assert.equal(await fs.readFile(path.join(project, 'app.txt'), 'utf8'), 'v1-local-uncommitted\n');
    assert.equal(await fs.readFile(path.join(project, 'notes-local.txt'), 'utf8'), 'edicao-local-inicial\n');

    // Histórico Git intacto
    assert.equal(await git(project, 'rev-parse', 'HEAD'), headBefore);
    assert.equal(await git(project, 'stash', 'list'), '');

    // Reabre a conversa e envia Turno 3 -> provedor recebe aviso da restauração
    const clickedReopen = await session2.app.run(`(() => {
      const btn = Array.from(document.querySelectorAll('.terminal-actions button')).find(b => b.textContent.includes('Reabrir com memória'));
      btn?.click();
      return Boolean(btn);
    })()`);
    assert.equal(clickedReopen, true, 'botão Reabrir com memória deve existir');
    await waitFor(() => session2.app.run(`Boolean(document.querySelector('.orchestrator-composer textarea'))`));
    await fill(session2.app, '.orchestrator-composer textarea', 'e2e-turn-3');
    await waitFor(() => session2.app.run(`!document.querySelector(".orchestrator-send")?.disabled`));
    await session2.app.run('document.querySelector(".orchestrator-send").click()');
    try {
      await waitFor(() => session2.app.run(`Array.from(document.querySelectorAll('.conversation-message.assistant')).some(m => m.textContent.includes('Ciente da restauracao'))`));
    } catch (err) {
      const diag = await session2.app.run(`({
        msgs: Array.from(document.querySelectorAll('.conversation-message, .conversation-note')).map(el => el.textContent),
        running: Boolean(document.querySelector('.conversation-status')),
      })`);
      throw new Error(err.message + ' DIAG=' + JSON.stringify(diag));
    }

    await pause(100);
    console.log('E2E turn-restore-ui passou integralmente.');
  } finally {
    await closeApp(session1);
    await closeApp(session2);
    await fs.rm(temporary, { recursive: true, force: true }).catch(() => {});
  }
})();
