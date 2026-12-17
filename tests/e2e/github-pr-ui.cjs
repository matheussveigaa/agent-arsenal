const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { githubFixture, gitFixture } = require('../unit/github-pr.cjs');
const { windows, root, waitFor, client } = require('./helpers.cjs');

(async () => {
  const cleanup = [];
  const repo = await gitFixture({ after: task => cleanup.push(task) });
  const profile = path.join(repo.root, 'profile');
  const bin = path.join(repo.root, 'bin');
  const logPath = path.join(repo.root, 'app.log');
  let child, main, app;
  try {
    const executable = path.join(root, 'release', windows ? 'win-unpacked/Agent Arsenal.exe' : 'linux-unpacked/agent-arsenal');
    await fs.access(executable);
    await fs.mkdir(profile);
    await fs.mkdir(bin);
    const provider = path.join(bin, 'fixture', 'claude');
    await fs.mkdir(path.dirname(provider));
    await fs.copyFile(path.join(__dirname, '..', 'fixtures', 'provider-cli.cjs'), provider);
    if (windows) {
      const npmEntry = path.join(bin, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js');
      await fs.mkdir(path.dirname(npmEntry), { recursive: true });
      await fs.writeFile(npmEntry, `process.argv[1] = ${JSON.stringify(provider)}; require(process.argv[1]);\n`);
      await fs.writeFile(path.join(bin, 'claude.cmd'), '@echo off\r\n');
    } else {
      await fs.writeFile(path.join(bin, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${provider}" "$@"\n`, { mode: 0o755 });
    }
    const args = ['--no-sandbox', '--disable-gpu', '--inspect=0', '--remote-debugging-port=0', '--user-data-dir=' + profile];
    const env = { ...process.env, CLAUDE_CONFIG_DIR: path.join(repo.root, 'claude-home') };
    const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path') ?? 'PATH';
    env[pathKey] = bin + path.delimiter + (env[pathKey] ?? '');
    const log = await fs.open(logPath, 'w');
    child = spawn(windows ? executable : 'xvfb-run', windows ? args : ['-a', executable, ...args],
      { cwd: root, env, stdio: ['ignore', log.fd, log.fd], windowsHide: true });
    child.on('error', error => console.error(error));
    await log.close();

    const inspector = await waitFor(async () => (await fs.readFile(logPath, 'utf8')).match(/ws:\/\/127\.0\.0\.1:\d+\/[^\s]+/)?.[0]);
    main = await waitFor(() => client(inspector));
    const port = await waitFor(async () => (await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
    const browser = await waitFor(async () => (await (await fetch('http://127.0.0.1:' + port + '/json/list')).json())
      .find(item => item.url.includes('dist/index.html')));
    app = await client(browser.webSocketDebuggerUrl);
    await main.run(`(() => {
      const electron = process.mainModule.require('electron');
      electron.dialog.showOpenDialog = async () => ({ filePaths: [${JSON.stringify(repo.worktree)}] });
      electron.BrowserWindow.getAllWindows().forEach(window => window.webContents.setBackgroundThrottling(false));
      const fixture = (${githubFixture.toString()})();
      const { githubPr, createGithubPrService } = process.mainModule.require('./services/github-pr.cjs');
      const { runGit } = process.mainModule.require('./services/worktrees.cjs');
      globalThis.prFixture = fixture.state;
      const service = createGithubPrService({
        request: fixture.request,
        git: async (args, cwd, options) => {
          await runGit(['push', '--', ${JSON.stringify(repo.bare)}, args[3]], cwd, options);
          fixture.state.pushes++;
          fixture.state.remoteHead = args[3].split(':')[0];
        },
      });
      Object.assign(githubPr, service, {
        readDetails(directory) {
          if (!fixture.state.staleDetails) return service.readDetails(directory);
          fixture.state.staleDetails = false;
          return createGithubPrService({
            request: (endpoint, payload) => !payload && endpoint.startsWith('repos/team/project/pulls?')
              ? Promise.resolve({ data: [], next: false }) : fixture.request(endpoint, payload),
          }).readDetails(directory);
        },
      });
      return true;
    })()`);

    const modal = '.github-pr-modal[open]';
    const click = selector => app.run(`(() => {
      const target = document.querySelector(${JSON.stringify(selector)});
      if (!target || target.disabled) return false;
      target.click();
      return true;
    })()`);
    const button = (container, label) => app.run(`(() => {
      const target = Array.from(document.querySelectorAll(${JSON.stringify(container + ' button')}))
        .find(el => el.textContent.trim() === ${JSON.stringify(label)});
      if (!target || target.disabled) return false;
      target.click();
      return true;
    })()`);
    const fill = (selector, value) => app.run(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    const includes = (selector, message) => app.run(`Boolean(document.querySelector(${JSON.stringify(selector)})
      ?.textContent.includes(${JSON.stringify(message)}))`);
    const closePr = async () => {
      await waitFor(() => click(modal + ' button[aria-label="Fechar"]'));
      await waitFor(() => app.run(`!document.querySelector(${JSON.stringify(modal)})`));
    };
    const openBySlash = async (expected = 'Comentários') => {
      await fill('.orchestrator-composer textarea', '/pr');
      await waitFor(() => click('.orchestrator-send'));
      await waitFor(() => includes(modal, expected));
    };
    const selectFeedback = async () => {
      assert.equal(await button(modal, 'Verificações'), true);
      assert.equal(await click(modal + ' input[aria-label="Selecionar verificação TypeScript"]'), true);
      assert.equal(await button(modal, 'Comentários'), true);
      assert.equal(await click(modal + ' input[aria-label="Selecionar comentário de revisora"]'), true);
    };

    await waitFor(() => click('.projects summary'));
    await waitFor(() => click('.projects-menu > button'));
    await waitFor(() => includes('.projects summary', path.basename(repo.worktree)));
    await app.run(`(() => {
      document.querySelector('.switch button').click();
      document.querySelector('.orchestrator-mode input:not(:checked)')?.click();
      Array.from(document.querySelectorAll('.harness')).find(button => /claude/i.test(button.textContent)).click();
      return true;
    })()`);
    await waitFor(() => click('.launch .primary'));
    await waitFor(() => click('.conversation-git .conversation-pr-trigger'));
    await waitFor(() => includes(modal, 'Fazer push da branch antes de criar o PR'));
    assert.equal(await app.run(`(() => {
      const modal = document.querySelector(${JSON.stringify(modal)});
      return !modal.querySelector('input[type=checkbox]').checked && modal.querySelector('button[type=submit]').disabled;
    })()`), true);
    assert.equal(await click(modal + ' input[type="checkbox"]'), true);
    assert.equal(await button(modal, 'Criar PR'), true);
    await waitFor(() => includes(modal, 'PR #42 criado'));
    await waitFor(() => includes(modal + ' [data-status="failing"]', 'CI falhou'));
    await closePr();

    await main.run('prFixture.staleDetails = true');
    await openBySlash('Título');
    await waitFor(() => button(modal, 'Criar PR'));
    await waitFor(() => includes(modal, 'PR #42 já existente'));
    assert.deepEqual(await main.run('[prFixture.posts, prFixture.pushes]'), [1, 1]);
    await closePr();

    await openBySlash();
    await main.run('prFixture.checkError = 403');
    await waitFor(() => button(modal, 'Atualizar'));
    await waitFor(() => includes(modal + ' [data-status="access_error"]', 'Sem acesso à CI'));
    assert.equal(await includes(modal, 'CI falhou'), false);
    await main.run('prFixture.checkError = 0');
    await waitFor(() => button(modal, 'Atualizar'));
    await waitFor(() => includes(modal + ' [data-status="failing"]', 'CI falhou'));
    await selectFeedback();
    assert.equal(await button(modal, 'Inserir no rascunho'), true);
    await waitFor(() => app.run(`document.querySelector('.orchestrator-composer textarea').value.includes('@src/check.ts:18')`));
    const draft = await app.run(`document.querySelector('.orchestrator-composer textarea').value`);
    assert.match(draft, /TypeScript \(failure\)/);
    assert.doesNotMatch(draft, /Lint passou|Comentário geral/);

    await openBySlash();
    await selectFeedback();
    assert.equal(await button(modal, 'Enviar à sessão'), true);
    await waitFor(() => includes('.conversation-history', 'Ajuste a validação.'));
    await waitFor(() => includes('.conversation-approval', 'mkdir test-example'));
    repo.git(repo.worktree, 'commit', '--allow-empty', '-m', 'commit após abertura do PR');
    await waitFor(() => button('.conversation-approval', 'Permitir uma vez'));
    await waitFor(() => includes('.conversation-history', 'Initial response from claude'));
    await waitFor(() => includes('.conversation-git', 'Commits locais não enviados'));
    await waitFor(() => click('.conversation-git .conversation-pr-trigger'));
    await waitFor(() => includes(modal, 'O PR está em outro commit'));
    await closePr();

    await waitFor(() => button('body', 'Worktrees'));
    await waitFor(() => includes('.worktree-card .worktree-pr-trigger [data-status="failing"]', 'PR #42 · CI falhou'));
    assert.equal(await click('.worktree-card .worktree-pr-trigger:has([data-status="failing"])'), true);
    await waitFor(() => includes(modal, 'GitHub · PR #42'));
    console.log('R06 Electron: barra, /pr, push, idempotência, CI, acesso, feedback, commit e worktrees');
  } finally {
    app?.close();
    main?.close();
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
    for (const task of cleanup) await task().catch(() => {});
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
