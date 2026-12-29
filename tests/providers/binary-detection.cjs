const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createDrivers } = require('../../electron/providers/registry.cjs');
const {
  createBinaryResolver, mergePath, parseRegistryPath, parseLoginShellPath, PATH_START, PATH_END,
} = require('../../electron/providers/binary-resolver.cjs');

const windows = process.platform === 'win32';
const binaries = { claude: 'claude', codex: 'codex', antigravity: 'agy' };
const authOk = {
  claude: { code: 0, stdout: '{"loggedIn":true}' },
  codex: { code: 0, stdout: 'Logged in using ChatGPT' },
  antigravity: { code: 0, stdout: '{}' },
};
const authLoggedOut = {
  claude: { code: 1, stdout: '{"loggedIn":false}' },
  codex: { code: 1, stderr: 'Not logged in' },
  antigravity: { code: 1, stdout: 'authentication required' },
};

// Fake CLI: answers only after stdin is closed (an interactive prompt would hang), records its environment.
const FAKE_CLI = `
const fs = require('node:fs'); const path = require('node:path');
const dir = __dirname;
const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
const kind = process.argv[2] === '--version' ? 'version' : 'auth';
const counter = path.join(dir, kind + '.count');
const calls = fs.existsSync(counter) ? Number(fs.readFileSync(counter, 'utf8')) : 0;
fs.writeFileSync(counter, String(calls + 1));
fs.appendFileSync(path.join(dir, 'env.log'), JSON.stringify({ kind, CI: process.env.CI, NO_COLOR: process.env.NO_COLOR, tty: process.stdin.isTTY === true }) + '\\n');
function finish(r) { process.stdout.write(r.stdout || ''); process.stderr.write(r.stderr || ''); process.exit(r.code || 0); }
process.stdin.on('end', () => {
  const first = calls === 0 ? cfg.first && cfg.first[kind] : undefined;
  if (first && first.hang) return setTimeout(() => finish(cfg[kind]), first.hang);
  finish(first || cfg[kind]);
});
process.stdin.resume();
`;

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'arsenal-detect-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  return root;
}

/** Native-looking binary (existence only) for detection tests, or a runnable wrapper around FAKE_CLI. */
function installFake(directory, id, { native = false, config = {} } = {}) {
  fs.mkdirSync(directory, { recursive: true });
  const name = binaries[id];
  if (native) {
    const file = path.join(directory, name + (windows ? '.exe' : ''));
    fs.writeFileSync(file, windows ? 'MZ' : '#!/bin/sh\nexit 0\n');
    if (!windows) fs.chmodSync(file, 0o755);
    return { file };
  }
  const data = path.join(directory, '.' + id);
  fs.mkdirSync(data, { recursive: true });
  const impl = path.join(data, 'impl.cjs');
  fs.writeFileSync(impl, FAKE_CLI);
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ version: { stdout: 'fake 9.9.9\n' }, auth: authOk[id], ...config }));
  const file = path.join(directory, name + (windows ? '.cmd' : ''));
  fs.writeFileSync(file, windows ? `@echo off\r\n"${process.execPath}" "${impl}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${impl}" "$@"\n`);
  if (!windows) fs.chmodSync(file, 0o755);
  const read = entry => fs.existsSync(path.join(data, entry)) ? fs.readFileSync(path.join(data, entry), 'utf8') : '';
  return {
    file,
    calls: kind => Number(read(kind + '.count') || 0),
    environments: () => read('env.log').split('\n').filter(Boolean).map(line => JSON.parse(line)),
  };
}

const failingRun = async () => { throw new Error('indisponível'); };

function driverWith(id, { dirs = [], home, run = failingRun } = {}) {
  const env = {
    PATH: dirs.join(path.delimiter), SHELL: '/bin/sh', SystemRoot: process.env.SystemRoot,
    APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
  };
  const driver = createDrivers()[id];
  driver.resolver = createBinaryResolver({ env, home, run });
  driver.probeRetryDelays = [0, 0];
  driver.locateDesktopBinary = async () => null; // never consult the real Codex Desktop package
  return { driver, env };
}

/** Wrapper fakes are .cmd on Windows; agy normally accepts only .exe, so widen it for probe tests. */
function allowShims(driver) {
  if (windows) driver.windowsExtensions = ['.exe', '.cmd'];
}

const sameFile = (actual, expected) => assert.equal(String(actual).toLowerCase(), expected.toLowerCase());

for (const id of Object.keys(binaries)) {
  test(`${id}: PATH herdado incompleto ainda encontra o CLI em local conhecido`, async t => {
    const home = path.join(tempRoot(t), 'home');
    const { file } = installFake(path.join(home, '.local', 'bin'), id, { native: true });
    const { driver } = driverWith(id, { dirs: [path.join(home, 'vazio')], home });
    sameFile(await driver.detectBinaryPath(), file);
  });

  test(`${id}: sem instalação, detecção retorna null e diagnóstico não lança`, async t => {
    const home = path.join(tempRoot(t), 'home');
    const { driver } = driverWith(id, { home });
    assert.equal(await driver.detectBinaryPath(), null);
    assert.deepEqual(await driver.diagnostic(), { path: null, version: null, auth: 'unknown' });
  });

  test(`${id}: PATH do shell de login/registro é incorporado ao ambiente`, async t => {
    const root = tempRoot(t);
    const extra = path.join(root, 'custom-bin');
    const { file } = installFake(extra, id, { native: true });
    const run = async () => ({
      stdout: windows ? `\r\n    Path    REG_EXPAND_SZ    ${extra}\r\n` : `ruído${PATH_START}${extra}:/usr/bin${PATH_END}fim`,
    });
    const { driver, env } = driverWith(id, { home: path.join(root, 'home'), run });
    sameFile(await driver.detectBinaryPath(), file);
    assert.ok(env.PATH.toLowerCase().includes(extra.toLowerCase()), 'PATH do processo deve incluir o diretório descoberto');
  });

  test(`${id}: cache negativo é invalidado por redetecção e instalação posterior é vista sem reabrir`, async t => {
    const home = path.join(tempRoot(t), 'home');
    const { driver } = driverWith(id, { home });
    driver.negativeCacheTtl = 60000;
    let lookups = 0;
    const resolve = driver.resolver.resolve;
    driver.resolver.resolve = (...args) => { lookups++; return resolve(...args); };

    assert.equal(await driver.detectBinaryPath(), null);
    const { file } = installFake(path.join(home, '.local', 'bin'), id, { native: true });
    assert.equal(await driver.detectBinaryPath(), null, 'dentro do TTL o miss é reaproveitado');
    assert.equal(lookups, 1);
    sameFile(await driver.redetectBinaryPath(), file);
    sameFile(await driver.detectBinaryPath(), file);
    assert.equal(lookups, 2, 'achado é reaproveitado sem nova varredura');

    fs.rmSync(file);
    assert.equal(await driver.detectBinaryPath(), null, 'binário removido invalida o cache positivo');
  });

  test(`${id}: cache negativo expira sozinho após o TTL`, async t => {
    const home = path.join(tempRoot(t), 'home');
    const { driver } = driverWith(id, { home });
    driver.negativeCacheTtl = 20;
    assert.equal(await driver.detectBinaryPath(), null);
    const { file } = installFake(path.join(home, '.local', 'bin'), id, { native: true });
    await new Promise(resolve => setTimeout(resolve, 40));
    sameFile(await driver.detectBinaryPath(), file);
  });

  test(`${id}: buscas simultâneas compartilham uma única varredura`, async t => {
    const home = path.join(tempRoot(t), 'home');
    const { driver } = driverWith(id, { home });
    let lookups = 0;
    const resolve = driver.resolver.resolve;
    driver.resolver.resolve = (...args) => { lookups++; return resolve(...args); };
    await Promise.all([driver.detectBinaryPath(), driver.detectBinaryPath(), driver.detectBinaryPath()]);
    assert.equal(lookups, 1);
  });

  test(`${id}: diagnóstico é não interativo (stdin fechado, CI/NO_COLOR) e lê versão e login`, async t => {
    const root = tempRoot(t);
    const bin = path.join(root, 'bin');
    const fake = installFake(bin, id);
    const { driver } = driverWith(id, { dirs: [bin], home: path.join(root, 'home') });
    allowShims(driver);
    const result = await driver.diagnostic();
    sameFile(result.path, fake.file);
    assert.equal(result.version, 'fake 9.9.9');
    assert.equal(result.auth, 'authenticated');
    const seen = fake.environments();
    assert.ok(seen.length >= 2);
    for (const item of seen) assert.deepEqual([item.CI, item.NO_COLOR, item.tty], ['1', '1', false]);
  });

  test(`${id}: diagnóstico identifica login necessário`, async t => {
    const root = tempRoot(t);
    const bin = path.join(root, 'bin');
    installFake(bin, id, { config: { auth: authLoggedOut[id] } });
    const { driver } = driverWith(id, { dirs: [bin], home: path.join(root, 'home') });
    allowShims(driver);
    assert.equal((await driver.diagnostic()).auth, 'unauthenticated');
  });

  test(`${id}: primeira execução com lock de configuração é repetida em vez de falhar`, async t => {
    const root = tempRoot(t);
    const bin = path.join(root, 'bin');
    const fake = installFake(bin, id, { config: { first: { version: { code: 1, stderr: 'config file is locked by another instance' } } } });
    const { driver } = driverWith(id, { dirs: [bin], home: path.join(root, 'home') });
    allowShims(driver);
    const result = await driver.diagnostic();
    assert.equal(result.version, 'fake 9.9.9');
    assert.equal(fake.calls('version'), 2);
  });

  test(`${id}: primeira execução lenta (cold start) sofre timeout e é repetida`, async t => {
    const root = tempRoot(t);
    const bin = path.join(root, 'bin');
    const fake = installFake(bin, id, { config: { first: { auth: { hang: 4000 } } } });
    const { driver } = driverWith(id, { dirs: [bin], home: path.join(root, 'home') });
    allowShims(driver);
    driver.authTimeout = 1500;
    const result = await driver.diagnostic();
    assert.equal(result.auth, 'authenticated');
    assert.equal(fake.calls('auth'), 2);
  });
}

test('mergePath mantém o PATH herdado primeiro e remove duplicatas', () => {
  assert.equal(mergePath('/a:/b', ['/b', '/c'], 'linux'), '/a:/b:/c');
  assert.equal(mergePath('C:\\A;C:\\B', ['c:\\b\\', 'C:\\C'], 'win32'), 'C:\\A;C:\\B;C:\\C');
});

test('parseRegistryPath expande variáveis e ignora linhas estranhas', () => {
  const output = '\r\nHKEY_CURRENT_USER\\Environment\r\n    Path    REG_EXPAND_SZ    %APPDATA%\\npm;C:\\Tools\r\n    Other    REG_SZ    x\r\n';
  assert.deepEqual(parseRegistryPath(output, { APPDATA: 'C:\\Users\\u\\AppData\\Roaming' }), ['C:\\Users\\u\\AppData\\Roaming\\npm', 'C:\\Tools']);
});

test('parseLoginShellPath ignora ruído de perfis do shell', () => {
  assert.deepEqual(parseLoginShellPath(`motd\n${PATH_START}/x/bin:/y/bin${PATH_END}\n`, 'linux'), ['/x/bin', '/y/bin']);
  assert.deepEqual(parseLoginShellPath('sem marcadores', 'linux'), []);
});
