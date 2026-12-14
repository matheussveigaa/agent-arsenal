const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const {
  parseVersion,
  compareVersions,
  selectReleaseAsset,
  parseSha256Sums,
  parseElectronBuilderYmlChecksum,
  verifyDownloadedChecksum,
  createUpdaterService,
} = require('../../electron/services/updater.cjs');
const { nextVersion, bumpProjectVersion } = require('../../scripts/bump-version.cjs');
const { generateChecksumsFile, publishRelease } = require('../../scripts/publish-release.cjs');

function tmpDir(prefix = 'arsenal-updater-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function startMockReleaseServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${address.port}`,
        close: () => new Promise(res => server.close(res)),
      });
    });
  });
}

test('parseVersion e compareVersions tratam semver e prerelease corretamente', () => {
  assert.equal(parseVersion('v0.5.15').normalized, '0.5.15');
  assert.equal(parseVersion('invalid'), null);
  assert.equal(compareVersions('0.5.15', '0.5.14'), 1);
  assert.equal(compareVersions('v0.5.14', '0.5.14'), 0);
  assert.equal(compareVersions('0.5.14', '0.5.15'), -1);
  assert.equal(compareVersions('0.6.0', '0.5.99'), 1);
  assert.equal(compareVersions('1.0.0', '1.0.0-beta.1'), 1);
  assert.equal(compareVersions('1.0.0-beta.2', '1.0.0-beta.1'), 1);
});

test('selectReleaseAsset escolhe o instalador certo para Windows e Linux (.run e .AppImage)', () => {
  const assets = [
    { name: 'Agent Arsenal Setup 0.6.0.exe', browser_download_url: 'https://example.com/win.exe', size: 1000 },
    { name: 'Agent Arsenal Setup 0.6.0.run', browser_download_url: 'https://example.com/linux.run', size: 2000 },
    { name: 'Agent Arsenal-0.6.0.AppImage', browser_download_url: 'https://example.com/linux.AppImage', size: 1900 },
    { name: 'SHA256SUMS.txt', browser_download_url: 'https://example.com/SHA256SUMS.txt', size: 120 },
  ];

  const win = selectReleaseAsset(assets, { platform: 'win32' });
  assert.equal(win.kind, 'windows-nsis');
  assert.equal(win.name, 'Agent Arsenal Setup 0.6.0.exe');

  const linuxRun = selectReleaseAsset(assets, { platform: 'linux', mode: 'linux-run' });
  assert.equal(linuxRun.kind, 'linux-run');
  assert.equal(linuxRun.name, 'Agent Arsenal Setup 0.6.0.run');

  const linuxAppImage = selectReleaseAsset(assets, { platform: 'linux', mode: 'linux-appimage' });
  assert.equal(linuxAppImage.kind, 'linux-appimage');
  assert.equal(linuxAppImage.name, 'Agent Arsenal-0.6.0.AppImage');

  const linuxFallback = selectReleaseAsset(
    assets.filter(a => !a.name.endsWith('.run')),
    { platform: 'linux', mode: 'linux-run' },
  );
  assert.equal(linuxFallback.kind, 'linux-appimage');
});

test('parseSha256Sums, parseElectronBuilderYmlChecksum e verifyDownloadedChecksum validam integridade', async t => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const sample = Buffer.from('binary-installer-content-1234567890');
  const filePath = path.join(dir, 'Agent Arsenal Setup 0.6.0.exe');
  fs.writeFileSync(filePath, sample);

  const sha256 = crypto.createHash('sha256').update(sample).digest('hex');
  const sha512 = crypto.createHash('sha512').update(sample).digest('base64');

  const parsed256 = parseSha256Sums(`${sha256}  Agent Arsenal Setup 0.6.0.exe\n`, 'Agent Arsenal Setup 0.6.0.exe');
  assert.deepEqual(parsed256, { algorithm: 'sha256', encoding: 'hex', expected: sha256 });
  assert.deepEqual(await verifyDownloadedChecksum(filePath, parsed256), { verified: true, skipped: false });

  // GitHub Releases substitui espaços por pontos no asset.name
  const parsed256GithubName = parseSha256Sums(`${sha256}  Agent Arsenal Setup 0.6.0.exe\n`, 'Agent.Arsenal.Setup.0.6.0.exe');
  assert.deepEqual(parsed256GithubName, { algorithm: 'sha256', encoding: 'hex', expected: sha256 });

  const parsed512 = parseElectronBuilderYmlChecksum(
    `version: 0.6.0\npath: Agent Arsenal Setup 0.6.0.exe\nsha512: ${sha512}\n`,
    'Agent Arsenal Setup 0.6.0.exe',
  );
  assert.deepEqual(parsed512, { algorithm: 'sha512', encoding: 'base64', expected: sha512 });
  assert.deepEqual(await verifyDownloadedChecksum(filePath, parsed512), { verified: true, skipped: false });

  await assert.rejects(
    () => verifyDownloadedChecksum(filePath, { algorithm: 'sha256', encoding: 'hex', expected: '0'.repeat(64) }),
    /verificação de integridade/i,
  );
});

test('consulta autenticada pelo gh tem prioridade e seleciona os instaladores do Windows e Linux', async () => {
  for (const [platform, extension] of [['win32', 'exe'], ['linux', 'run']]) {
    const installer = `Agent Arsenal Setup 0.6.0.${extension}`;
    const release = {
      tag_name: 'v0.6.0',
      assets: [{ name: installer, browser_download_url: `https://github.com/example/arsenal/releases/download/v0.6.0/setup.${extension}` }],
    };
    const updater = createUpdaterService({
      currentVersion: '0.5.63',
      userDataDir: os.tmpdir(),
      platform,
      env: { ARSENAL_UPDATE_REPO: 'example/arsenal' },
      execGh: async (command, args, options) => {
        assert.equal(command, 'gh');
        assert.deepEqual(args, [
          'api', '--hostname', 'github.com', '--include', '--header', 'Accept: application/vnd.github+json',
          'repos/example/arsenal/releases/latest',
        ]);
        assert.equal(options.env.GH_PROMPT_DISABLED, '1');
        assert.equal(options.windowsHide, true);
        return { stdout: `HTTP/2.0 200 OK\nContent-Type: application/json\r\n\r\n${JSON.stringify(release)}` };
      },
      fetchImpl: async () => assert.fail('A consulta autenticada dispensa a consulta pública'),
    });
    const state = await updater.checkForUpdates({ manual: true });
    assert.equal(state.status, 'available', state.error);
    assert.equal(state.availableVersion, '0.6.0');
    assert.equal(state.asset.name, installer);
  }
});

test('consulta pública cobre gh ausente, sem login e com credenciais rejeitadas', async t => {
  for (const [name, failure] of [
    ['ausente', { code: 'ENOENT' }],
    ['sem login', { code: 4, stderr: 'gh auth login' }],
    ['credenciais rejeitadas', { code: 1, stdout: 'HTTP/2.0 401 Unauthorized\r\n\r\n{}' }],
  ]) {
    await t.test(name, async () => {
      const calls = [];
      const updater = createUpdaterService({
        currentVersion: '0.5.63',
        userDataDir: os.tmpdir(),
        env: { ARSENAL_UPDATE_REPO: 'example/arsenal' },
        execGh: async () => {
          calls.push('gh');
          throw Object.assign(new Error(), failure);
        },
        fetchImpl: async (url, options) => {
          calls.push('fetch');
          assert.equal(url, 'https://api.github.com/repos/example/arsenal/releases/latest');
          assert.equal(new Headers(options.headers).has('Authorization'), false);
          return Response.json({ tag_name: 'v0.6.0' });
        },
      });
      const state = await updater.checkForUpdates({ manual: true });
      assert.equal(state.availableVersion, '0.6.0', state.error);
      assert.deepEqual(calls, ['gh', 'fetch']);
    });
  }
});

test('respostas HTTP 404 e 403 do gh preservam o resultado da consulta', async () => {
  for (const [status, expected] of [[404, 'up-to-date'], [403, 'error']]) {
    const updater = createUpdaterService({
      userDataDir: os.tmpdir(),
      env: {},
      execGh: async () => {
        throw Object.assign(new Error(), { code: 1, stdout: `HTTP/2.0 ${status}\n\n{}` });
      },
      fetchImpl: async () => assert.fail('A resposta autenticada deve ser usada'),
    });
    const state = await updater.checkForUpdates({ manual: true });
    assert.equal(state.status, expected);
    if (status === 403) assert.match(state.error, /HTTP 403/);
  }
});

test('feed personalizado usa o transporte HTTP direto', async () => {
  let ghCalls = 0;
  const updater = createUpdaterService({
    userDataDir: os.tmpdir(),
    env: { ARSENAL_UPDATE_FEED_URL: 'https://example.com/releases/latest' },
    execGh: async () => {
      ghCalls += 1;
    },
    fetchImpl: async url => {
      assert.equal(url, 'https://example.com/releases/latest');
      return Response.json({ tag_name: 'v0.6.0' });
    },
  });
  const state = await updater.checkForUpdates({ manual: true });
  assert.equal(state.availableVersion, '0.6.0', state.error);
  assert.equal(ghCalls, 0);
});

test('fluxo completo Windows: check -> download (SHA-256) -> install (/S --force-run + quit)', async t => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const payload = Buffer.from('MZ-fake-nsis-installer-payload-' + 'x'.repeat(2048));
  const payloadSha = crypto.createHash('sha256').update(payload).digest('hex');
  const assetName = 'Agent Arsenal Setup 0.9.0.exe';

  let baseUrl = '';
  const mock = await startMockReleaseServer((req, res) => {
    if (req.url === '/releases/latest') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        tag_name: 'v0.9.0',
        name: 'Agent Arsenal v0.9.0',
        body: 'Notas da versão 0.9.0',
        html_url: `${baseUrl}/release-page`,
        published_at: '2026-12-08T12:00:00Z',
        assets: [
          { name: assetName, browser_download_url: `${baseUrl}/assets/win.exe`, size: payload.length },
          { name: 'SHA256SUMS.txt', browser_download_url: `${baseUrl}/assets/SHA256SUMS.txt`, size: 120 },
        ],
      }));
      return;
    }
    if (req.url === '/assets/win.exe') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(payload.length) });
      res.end(payload);
      return;
    }
    if (req.url === '/assets/SHA256SUMS.txt') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(`${payloadSha}  ${assetName}\n`);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  baseUrl = mock.baseUrl;
  t.after(() => mock.close());

  const spawned = [];
  let quitCalled = 0;
  const events = [];

  const updater = createUpdaterService({
    currentVersion: '0.5.14',
    userDataDir: dir,
    platform: 'win32',
    env: { ARSENAL_UPDATE_FEED_URL: `${baseUrl}/releases/latest` },
    spawnImpl: (command, args, opts) => {
      spawned.push({ command, args, opts });
      return { unref() {} };
    },
    quitApp: () => { quitCalled += 1; },
    onStateChange: next => events.push(next.status),
  });

  const checked = await updater.checkForUpdates({ manual: true });
  assert.equal(checked.status, 'available');
  assert.equal(checked.availableVersion, '0.9.0');
  assert.equal(checked.asset.kind, 'windows-nsis');

  const downloaded = await updater.downloadUpdate();
  assert.equal(downloaded.status, 'downloaded');
  assert.equal(downloaded.progress.percent, 100);
  assert.ok(fs.existsSync(downloaded.downloadedFilePath));

  const installing = await updater.installUpdate();
  assert.equal(installing.status, 'installing');
  assert.equal(quitCalled, 1);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].command, downloaded.downloadedFilePath);
  assert.deepEqual(spawned[0].args, ['/S', '--force-run']);
  assert.equal(spawned[0].opts.detached, true);
  assert.ok(events.includes('available') && events.includes('downloading') && events.includes('downloaded'));
});

test('fluxo completo Linux (.run + manifest.env): check -> download -> install helper script', async t => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const fakeHome = path.join(dir, 'home');
  const installDir = path.join(fakeHome, '.local', 'share', 'agent-arsenal');
  fs.mkdirSync(installDir, { recursive: true });
  fs.writeFileSync(path.join(installDir, 'manifest.env'), `INSTALL_DIR=${installDir}\nSYSTEM_INSTALL=0\n`, 'utf8');

  const payload = Buffer.from('#!/usr/bin/env bash\necho updated\n');
  const payloadSha = crypto.createHash('sha256').update(payload).digest('hex');
  const assetName = 'Agent Arsenal Setup 0.9.1.run';

  let baseUrl = '';
  const mock = await startMockReleaseServer((req, res) => {
    if (req.url === '/releases/latest') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        tag_name: 'v0.9.1',
        name: 'Agent Arsenal v0.9.1',
        html_url: `${baseUrl}/release`,
        assets: [
          { name: assetName, browser_download_url: `${baseUrl}/assets/linux.run`, size: payload.length },
          { name: 'Agent Arsenal-0.9.1.AppImage', browser_download_url: `${baseUrl}/assets/linux.AppImage`, size: payload.length },
          { name: 'SHA256SUMS.txt', browser_download_url: `${baseUrl}/assets/SHA256SUMS.txt`, size: 120 },
        ],
      }));
      return;
    }
    if (req.url === '/assets/linux.run') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(payload.length) });
      res.end(payload);
      return;
    }
    if (req.url === '/assets/SHA256SUMS.txt') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(`${payloadSha}  ${assetName}\n`);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  baseUrl = mock.baseUrl;
  t.after(() => mock.close());

  const spawned = [];
  let quitCalled = 0;

  const updater = createUpdaterService({
    currentVersion: '0.5.14',
    userDataDir: path.join(dir, 'userdata'),
    platform: 'linux',
    homeDir: fakeHome,
    currentPid: 4242,
    env: { ARSENAL_UPDATE_FEED_URL: `${baseUrl}/releases/latest` },
    spawnImpl: (command, args, opts) => {
      spawned.push({ command, args, opts });
      return { unref() {} };
    },
    quitApp: () => { quitCalled += 1; },
  });

  const checked = await updater.checkForUpdates({ manual: true });
  assert.equal(checked.status, 'available');
  assert.equal(checked.asset.kind, 'linux-run');

  const downloaded = await updater.downloadUpdate();
  assert.equal(downloaded.status, 'downloaded');

  await updater.installUpdate();
  assert.equal(quitCalled, 1);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].command, 'bash');
  const helperPath = spawned[0].args[0];
  assert.ok(fs.existsSync(helperPath));
  const helperContent = fs.readFileSync(helperPath, 'utf8');
  assert.ok(helperContent.includes('TARGET_PID=4242'));
  assert.ok(helperContent.includes('--yes --launch'));
  assert.ok(helperContent.includes(installDir));
});

test('fluxo completo Linux (AppImage standalone): substitui APPIMAGE e reinicia', async t => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const standaloneAppImage = path.join(dir, 'Agent Arsenal.AppImage');
  fs.writeFileSync(standaloneAppImage, 'old-appimage-bytes');

  const newPayload = Buffer.from('new-appimage-bytes-v0.9.2');
  const assetName = 'Agent Arsenal-0.9.2.AppImage';

  let baseUrl = '';
  const mock = await startMockReleaseServer((req, res) => {
    if (req.url === '/releases/latest') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        tag_name: 'v0.9.2',
        assets: [
          { name: assetName, browser_download_url: `${baseUrl}/assets/linux.AppImage`, size: newPayload.length },
        ],
      }));
      return;
    }
    if (req.url === '/assets/linux.AppImage') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(newPayload.length) });
      res.end(newPayload);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  baseUrl = mock.baseUrl;
  t.after(() => mock.close());

  const spawned = [];
  let quitCalled = 0;

  const updater = createUpdaterService({
    currentVersion: '0.5.14',
    userDataDir: path.join(dir, 'userdata'),
    platform: 'linux',
    homeDir: path.join(dir, 'empty-home'),
    env: {
      APPIMAGE: standaloneAppImage,
      ARSENAL_UPDATE_FEED_URL: `${baseUrl}/releases/latest`,
    },
    spawnImpl: (command, args, opts) => {
      spawned.push({ command, args, opts });
      return { unref() {} };
    },
    quitApp: () => { quitCalled += 1; },
  });

  const checked = await updater.checkForUpdates({ manual: true });
  assert.equal(checked.asset.kind, 'linux-appimage');
  await updater.downloadUpdate();
  await updater.installUpdate();

  assert.equal(quitCalled, 1);
  assert.equal(fs.readFileSync(standaloneAppImage, 'utf8'), 'new-appimage-bytes-v0.9.2');
  assert.equal(spawned[0].command, standaloneAppImage);
});

test('download rejeita checksum corrompido e versão atual retorna up-to-date', async t => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let mode = 'corrupt';
  let baseUrl = '';
  const mock = await startMockReleaseServer((req, res) => {
    if (req.url === '/releases/latest') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        tag_name: mode === 'uptodate' ? 'v0.5.14' : 'v0.9.9',
        assets: [
          { name: 'Agent Arsenal Setup 0.9.9.exe', browser_download_url: `${baseUrl}/win.exe`, size: 10 },
          { name: 'SHA256SUMS.txt', browser_download_url: `${baseUrl}/SHA256SUMS.txt`, size: 90 },
        ],
      }));
      return;
    }
    if (req.url === '/win.exe') {
      res.writeHead(200);
      res.end('tampered!!');
      return;
    }
    if (req.url === '/SHA256SUMS.txt') {
      res.writeHead(200);
      res.end(`${'a'.repeat(64)}  Agent Arsenal Setup 0.9.9.exe\n`);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  baseUrl = mock.baseUrl;
  t.after(() => mock.close());

  const updater = createUpdaterService({
    currentVersion: '0.5.14',
    userDataDir: dir,
    platform: 'win32',
    env: { ARSENAL_UPDATE_FEED_URL: `${baseUrl}/releases/latest` },
  });

  await updater.checkForUpdates({ manual: true });
  const failed = await updater.downloadUpdate();
  assert.equal(failed.status, 'error');
  assert.match(failed.error, /verificação de integridade/i);
  assert.equal(failed.downloadedFilePath, null);

  mode = 'uptodate';
  const upToDate = await updater.checkForUpdates({ manual: true });
  assert.equal(upToDate.status, 'up-to-date');
  assert.equal(upToDate.availableVersion, null);
});

test('bump-version.cjs incrementa package.json, package-lock.json e install-linux.sh preservando LF', t => {
  const dir = tmpDir('arsenal-bump-test-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'test', version: '0.5.14' }, null, 2) + '\n');
  fs.writeFileSync(
    path.join(dir, 'package-lock.json'),
    JSON.stringify({ name: 'test', version: '0.5.14', packages: { '': { name: 'test', version: '0.5.14' } } }, null, 2) + '\n',
  );
  fs.writeFileSync(path.join(dir, 'scripts', 'install-linux.sh'), '#!/usr/bin/env bash\nINSTALLER_VERSION="0.5.14"\n', 'utf8');

  assert.equal(nextVersion('0.5.14', 'patch'), '0.5.15');
  assert.equal(nextVersion('0.5.14', 'minor'), '0.6.0');
  assert.equal(nextVersion('0.5.14', 'major'), '1.0.0');

  const res = bumpProjectVersion({ rootDir: dir, kind: 'patch' });
  assert.equal(res.previous, '0.5.14');
  assert.equal(res.version, '0.5.15');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version, '0.5.15');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'package-lock.json'), 'utf8')).packages[''].version, '0.5.15');
  const linuxScript = fs.readFileSync(path.join(dir, 'scripts', 'install-linux.sh'), 'utf8');
  assert.equal(linuxScript.includes('\r'), false);
  assert.ok(linuxScript.includes('INSTALLER_VERSION="0.5.15"'));
});

test('publish-release.cjs gera SHA256SUMS.txt e envia assets para a API do GitHub', async t => {
  const dir = tmpDir('arsenal-publish-test-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const releaseDir = path.join(dir, 'release');
  fs.mkdirSync(releaseDir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: 'agent-arsenal',
    version: '0.5.15',
    build: { productName: 'Agent Arsenal', directories: { output: 'release' } },
  }));
  fs.writeFileSync(path.join(releaseDir, 'Agent Arsenal Setup 0.5.15.exe'), 'win-bytes');
  fs.writeFileSync(path.join(releaseDir, 'Agent Arsenal Setup 0.5.15.run'), 'linux-run-bytes');
  fs.writeFileSync(path.join(releaseDir, 'Agent Arsenal-0.5.15.AppImage'), 'linux-appimage-bytes');

  const checksumResult = await generateChecksumsFile(releaseDir, '0.5.15');
  assert.equal(checksumResult.entries.length, 3);
  assert.ok(fs.existsSync(checksumResult.checksumPath));

  const uploadedAssets = [];
  let baseUrl = '';
  const mock = await startMockReleaseServer((req, res) => {
    if (req.method === 'GET' && req.url === '/repos/matheussveigaa/agent-arsenal/releases/tags/v0.5.15') {
      res.writeHead(404);
      res.end();
      return;
    }
    if (req.method === 'POST' && req.url === '/repos/matheussveigaa/agent-arsenal/releases') {
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: 101,
        html_url: `${baseUrl}/releases/v0.5.15`,
        upload_url: `${baseUrl}/upload/101{?name,label}`,
        assets: [],
      }));
      return;
    }
    if (req.method === 'POST' && req.url.startsWith('/upload/101?name=')) {
      const name = decodeURIComponent(req.url.split('name=')[1]);
      const chunks = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        uploadedAssets.push({ name, size: Buffer.concat(chunks).length });
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: uploadedAssets.length, name }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  baseUrl = mock.baseUrl;
  t.after(() => mock.close());

  const published = await publishRelease({
    rootDir: dir,
    token: 'fake-token',
    apiBase: baseUrl,
  });
  assert.equal(published.published, true);
  assert.equal(published.uploaded.length, 4);
  assert.ok(uploadedAssets.some(a => a.name === 'SHA256SUMS.txt'));
  assert.ok(uploadedAssets.some(a => a.name === 'Agent Arsenal Setup 0.5.15.exe'));
  assert.ok(uploadedAssets.some(a => a.name === 'Agent Arsenal Setup 0.5.15.run'));
});
