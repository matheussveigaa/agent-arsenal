const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { utilityProcess } = require('electron');

const initializations = new Set();

async function exists(file) {
  try {
    await fs.lstat(file);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function findOpenSpec(project) {
  if (!project) return null;
  let folder = await fs.realpath(project);
  for (;;) {
    const candidate = path.join(folder, 'openspec');
    if (await exists(candidate)) return candidate;
    const parent = path.dirname(folder);
    if (parent === folder || await exists(path.join(folder, '.git'))) return null;
    folder = parent;
  }
}

function runInit(folder, home) {
  const child = utilityProcess.fork(path.join(__dirname, 'openspec-worker.cjs'), [], {
    cwd: folder,
    stdio: 'pipe',
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      APPDATA: home,
      LOCALAPPDATA: home,
      XDG_CONFIG_HOME: home,
      XDG_DATA_HOME: home,
      XDG_STATE_HOME: home,
      OPENSPEC_TELEMETRY: '0',
      NO_COLOR: '1',
      CI: '1',
    },
  });
  return new Promise((resolve, reject) => {
    let diagnostics = '';
    let timedOut = false;
    const capture = chunk => { diagnostics = (diagnostics + chunk.toString()).slice(-3000); };
    child.stderr.on('data', capture);
    child.stdout.on('data', capture);
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, 30000);
    child.once('exit', code => {
      clearTimeout(timer);
      if (timedOut) reject(new Error('O CLI do OpenSpec excedeu o tempo de inicialização.'));
      else if (code === 0) resolve();
      else reject(new Error(diagnostics.trim() || 'O CLI do OpenSpec não conseguiu inicializar o projeto.'));
    });
  });
}

async function initializeOpenSpec(project) {
  const root = await fs.realpath(project);
  if (initializations.has(root)) throw new Error('Já há uma inicialização em andamento neste projeto.');
  initializations.add(root);
  let temporary;
  try {
    if (await findOpenSpec(root)) return 'existing';
    temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-openspec-'));
    const staging = path.join(temporary, 'project');
    const home = path.join(temporary, 'home');
    await Promise.all([fs.mkdir(staging), fs.mkdir(home)]);
    await runInit(staging, home);
    const generated = path.join(staging, 'openspec');
    for (const name of ['config.yaml', 'specs', 'changes']) await fs.stat(path.join(generated, name));
    if (await findOpenSpec(root)) return 'existing';
    const target = path.join(root, 'openspec');
    try {
      await fs.mkdir(target);
    } catch (error) {
      if (error.code === 'EEXIST') return 'existing';
      throw error;
    }
    for (const entry of await fs.readdir(generated)) {
      await fs.cp(path.join(generated, entry), path.join(target, entry), {
        recursive: true,
        force: false,
        errorOnExist: true,
      });
    }
    return 'created';
  } finally {
    initializations.delete(root);
    if (temporary) await fs.rm(temporary, { recursive: true, force: true }).catch(console.warn);
  }
}

module.exports = { findOpenSpec, initializeOpenSpec };
