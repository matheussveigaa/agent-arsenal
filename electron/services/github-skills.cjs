const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { readSkill, skillManifestNames } = require('./registry.cjs');

const exec = promisify(execFile);
const activeImports = new Set();
const excludedFolders = new Set(['.git', 'node_modules', 'dist', 'build', '.next', 'coverage']);

function parseRepository(input) {
  const value = typeof input === 'string' ? input.trim().replace(/^https:\/\/github\.com\//i, '').replace(/\/$/, '').replace(/\.git$/i, '') : '';
  if (!/^[a-z\d](?:[a-z\d-]{0,38})\/[a-z\d_.-]{1,100}$/i.test(value) || /\/\.{1,2}$/.test(value)) {
    throw new Error('Informe um repositório no formato organização/repositório ou uma URL de github.com.');
  }
  return value.toLowerCase();
}

async function cloneRepository(repository, destination) {
  const options = {
    cwd: path.dirname(destination),
    windowsHide: true,
    timeout: 120_000,
    env: { ...process.env, GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0', GIT_LFS_SKIP_SMUDGE: '1' },
  };
  try {
    await exec('gh', ['auth', 'status', '--active', '--hostname', 'github.com'], options);
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('Instale o GitHub CLI (gh), disponibilize-o no PATH e reabra o app.');
    throw new Error('Verifique a sessão do GitHub CLI com gh auth status ou entre com gh auth login.');
  }
  try {
    await exec('gh', ['repo', 'clone', `https://github.com/${repository}`, destination, '--',
      '--depth=1', '--no-recurse-submodules', '--config', 'credential.helper=',
      '--config', 'credential.https://github.com.helper=!gh auth git-credential'], options);
  } catch {
    throw new Error('Não foi possível baixar o repositório. Confira o endereço, a instalação do Git, a conexão e o acesso da conta ativa, incluindo SSO da organização.');
  }
}

async function collectSkills(directory, root, output, repository) {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  let count = 0;
  for (const manifest of skillManifestNames) {
    if (!entries.some(entry => entry.name === manifest && entry.isFile())) continue;
    const skill = await readSkill(path.join(directory, manifest), 'global', path.basename(directory === root ? repository : directory));
    if (!skill?.instructions) continue;
    const relative = path.relative(root, directory).split(path.sep).join('/');
    const key = createHash('sha256').update(relative).digest('hex').slice(0, 20);
    const destination = path.join(output, key);
    await fs.cp(directory, destination, {
      recursive: true,
      filter: async source => !excludedFolders.has(path.basename(source).toLowerCase())
        && !(await fs.lstat(source)).isSymbolicLink(),
    });
    // Keep a human-readable fallback for manifests that omit the name.
    await fs.writeFile(path.join(destination, '.arsenal-import.json'), JSON.stringify({ name: skill.name, repository, manifest }));
    count++;
    break;
  }
  for (const entry of entries) {
    if (entry.isDirectory() && !excludedFolders.has(entry.name.toLowerCase())) {
      count += await collectSkills(path.join(directory, entry.name), root, output, repository);
    }
  }
  return count;
}

async function importGithubSkills(input, root, clone = cloneRepository) {
  const repository = parseRepository(input);
  const key = createHash('sha256').update(repository).digest('hex').slice(0, 20);
  const destination = path.resolve(root, key);
  if (activeImports.has(destination)) throw new Error('Este repositório já está sendo importado.');
  activeImports.add(destination);
  let staging;
  try {
    await fs.mkdir(root, { recursive: true });
    staging = await fs.mkdtemp(path.join(path.resolve(root), '.import-'));
    const checkout = path.join(staging, 'checkout');
    const output = path.join(staging, 'skills');
    await clone(repository, checkout);
    await fs.mkdir(output);
    const count = await collectSkills(checkout, checkout, output, repository);
    if (!count) throw new Error('O repositório não contém skills com instruções em SKILL.md, skill.yaml ou skill.yml.');
    const backup = path.join(staging, 'previous');
    const replacing = await fs.rename(destination, backup).then(() => true).catch(error => {
      if (error.code === 'ENOENT') return false;
      throw error;
    });
    try {
      await fs.rename(output, destination);
    } catch (error) {
      if (replacing) {
        try { await fs.rename(backup, destination); }
        catch { staging = undefined; }
      }
      throw error;
    }
    return { repository, count };
  } finally {
    activeImports.delete(destination);
    if (staging) await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}

module.exports = { importGithubSkills };
