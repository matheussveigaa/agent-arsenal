const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { windows, root, waitFor, client } = require('./helpers.cjs');

(async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-updater-e2e-'));
  const profile = path.join(temporary, 'profile');
  await fs.mkdir(profile, { recursive: true });

  const installerName = windows ? 'Agent Arsenal Setup 99.0.0.exe' : 'Agent Arsenal Setup 99.0.0.run';
  const installerPayload = Buffer.from(
    windows ? 'MZ-e2e-fake-windows-installer-99.0.0' : '#!/usr/bin/env bash\necho e2e-fake-linux-installer-99.0.0\n',
  );
  const installerSha = crypto.createHash('sha256').update(installerPayload).digest('hex');

  let baseUrl = '';
  const server = http.createServer((req, res) => {
    if (req.url === '/releases/latest') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        tag_name: 'v99.0.0',
        name: 'Agent Arsenal v99.0.0',
        body: 'Melhorias de atualização automática.',
        html_url: `${baseUrl}/release-notes`,
        published_at: '2026-12-08T12:00:00Z',
        assets: [
          { name: installerName, browser_download_url: `${baseUrl}/installer`, size: installerPayload.length },
          { name: 'SHA256SUMS.txt', browser_download_url: `${baseUrl}/SHA256SUMS.txt`, size: 120 },
        ],
      }));
      return;
    }
    if (req.url === '/installer') {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(installerPayload.length),
      });
      res.end(installerPayload);
      return;
    }
    if (req.url === '/SHA256SUMS.txt') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(`${installerSha}  ${installerName}\n`);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });

  let processHandle;
  let app;
  let main;
  try {
    const logPath = path.join(temporary, 'app.log');
    const log = await fs.open(logPath, 'w');
    const executable = path.join(root, 'release', windows ? 'win-unpacked/Agent Arsenal.exe' : 'linux-unpacked/agent-arsenal');
    const args = ['--no-sandbox', '--disable-gpu', '--inspect=0', '--remote-debugging-port=0', '--user-data-dir=' + profile];
    const env = {
      ...process.env,
      ARSENAL_UPDATE_FEED_URL: `${baseUrl}/releases/latest`,
      ARSENAL_AUTO_CHECK_DELAY_MS: '100',
    };
    processHandle = spawn(
      windows ? executable : 'xvfb-run',
      windows ? args : ['-a', executable, ...args],
      { cwd: root, env, windowsHide: true, stdio: ['ignore', log.fd, log.fd] },
    );
    await log.close();

    const inspect = await waitFor(async () => (await fs.readFile(logPath, 'utf8')).match(/ws:\/\/127\.0\.0\.1:\d+\/[^\s]+/)?.[0]);
    main = await waitFor(() => client(inspect));
    const port = await waitFor(async () => (await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
    const target = await waitFor(async () => (await (await fetch('http://127.0.0.1:' + port + '/json/list')).json()).find(item => item.url.includes('dist/index.html')));
    app = await client(target.webSocketDebuggerUrl);
    if (windows) await main.run(`process.mainModule.require('electron').BrowserWindow.getAllWindows().forEach(w => w.webContents.setBackgroundThrottling(false)); true`);

    // 1. Aviso de nova versão deve aparecer automaticamente no banner e na sidebar
    await waitFor(() => app.run(`document.querySelector('[data-testid="update-banner"]')?.textContent?.includes('v99.0.0')`));
    const bannerText = await app.run(`document.querySelector('[data-testid="update-banner"]')?.textContent || ''`);
    assert.match(bannerText, /Nova versão disponível:\s*v99\.0\.0/);

    const versionLabel = await app.run(`document.querySelector('[data-testid="app-version"]')?.textContent || ''`);
    assert.match(versionLabel, /^v\d+\.\d+\.\d+/);

    const pillText = await app.run(`document.querySelector('[data-testid="sidebar-update-pill"]')?.textContent || ''`);
    assert.match(pillText, /Nova versão v99\.0\.0/);

    // 2. Dispensar o banner e reabrir clicando no indicador da sidebar
    await app.run(`document.querySelector('[data-testid="update-banner"] .update-banner-close').click()`);
    await waitFor(() => app.run(`!document.querySelector('[data-testid="update-banner"]')`));
    await app.run(`document.querySelector('[data-testid="sidebar-update-pill"]').click()`);
    await waitFor(() => app.run(`document.querySelector('[data-testid="update-banner"]')?.textContent?.includes('v99.0.0')`));

    // 3. Baixar atualização com verificação SHA-256 até o estado "pronta para instalar"
    await app.run(`document.querySelector('[data-testid="update-banner"] .update-banner-primary').click()`);
    await waitFor(() => app.run(`document.querySelector('[data-testid="update-banner"]')?.textContent?.includes('pronta para instalar')`));

    const readyText = await app.run(`document.querySelector('[data-testid="update-banner"]')?.textContent || ''`);
    assert.match(readyText, /Instalar e reiniciar/);

    const downloadedPath = path.join(profile, 'updates', '99.0.0', installerName);
    const savedBytes = await fs.readFile(downloadedPath);
    assert.equal(Buffer.compare(savedBytes, installerPayload), 0);

    console.log('Updater e2e OK:', { versionLabel, installerName });
  } finally {
    app?.close();
    main?.close();
    if (processHandle && !processHandle.killed) {
      try { processHandle.kill(); } catch {}
    }
    await new Promise(resolve => server.close(resolve));
    await fs.rm(temporary, { recursive: true, force: true }).catch(() => {});
  }
})().catch(error => {
  console.error(error);
  process.exit(1);
});
