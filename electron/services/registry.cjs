const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const yaml = require('js-yaml');
const chokidar = require('chokidar');
const builtin = require('../../resources/skills/catalog.json');

const skillManifestNames = ['SKILL.md', 'skill.yaml', 'skill.yml'];

async function readSkill(file, scope, fallback) {
      try {
        const stat = await fs.lstat(file);
        if (!stat.isFile() || stat.size > 1024 * 1024) return null;
        const raw = await fs.readFile(file, 'utf8');
        const markdown = file.toLowerCase().endsWith('.md');
        const match = raw.match(/^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
        const data = (markdown ? (match ? yaml.load(match[1]) : {}) : yaml.load(raw)) || {};
        if (typeof data !== 'object' || Array.isArray(data)) return null;
        const instructions = markdown ? raw.slice(match?.[0].length ?? 0) : data.instructions ?? data.prompt;
        return {
          id: String(data.id || data.name || fallback.replace(/\.(md|ya?ml)$/i, '')),
          name: String(data.name || fallback),
          description: String(data.description || ''),
          category: String(data.category || 'Personalizada'),
          scope,
          instructions: typeof instructions === 'string' ? instructions.trim() : '',
        };
      } catch { return null; }
}

async function listSkills(dir, scope) {
  const result = [];
  for (const entry of await directoryEntries(dir)) {
    const candidates = entry.isDirectory() ? skillManifestNames.map(f => path.join(dir, entry.name, f)) : /\.(md|ya?ml)$/i.test(entry.name) ? [path.join(dir, entry.name)] : [];
    for (const file of candidates) {
      const skill = await readSkill(file, scope, entry.name);
      if (skill) {
        result.push(skill);
        break;
      }
    }
  }
  return result;
}
async function directoryEntries(directory) {
  try {
    if (!(await fs.lstat(directory)).isDirectory()) return [];
    return (await fs.readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) return [];
    throw error;
  }
}

async function markdownFiles(root, relative = '') {
  const files = [];
  for (const entry of await directoryEntries(path.join(root, relative))) {
    const name = relative ? relative + '/' + entry.name : entry.name;
    if (entry.name.startsWith('.')) continue;
    if (entry.isDirectory()) files.push(...await markdownFiles(root, name));
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue;
    let handle;
    try {
      handle = await fs.open(path.join(root, name), 'r');
      const buffer = Buffer.alloc(50001);
      const { bytesRead } = await handle.read(buffer);
      files.push({ name, content: buffer.toString('utf8', 0, Math.min(bytesRead, 50000)), truncated: bytesRead > 50000 });
    } catch (error) {
      if (!['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) throw error;
    } finally { await handle?.close(); }
  }
  return files;
}

async function changeDocuments(directory, excludeArchive = false) {
  const changes = [];
  for (const entry of await directoryEntries(directory)) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || (excludeArchive && entry.name === 'archive')) continue;
    changes.push({ name: entry.name, files: await markdownFiles(path.join(directory, entry.name)) });
  }
  return changes;
}

async function getWorkspaceSpecs(workspace, inherited) {
  if (!workspace) return [];
  const ignored = new Set(['openspec', 'node_modules', 'vendor', 'build', 'dist', 'coverage', 'target']);
  const pending = [workspace];
  const groups = [];
  async function add(directory, openspecPath) {
    const changesPath = path.join(openspecPath, 'changes');
    const [specs, changes, archive] = await Promise.all([
      markdownFiles(path.join(openspecPath, 'specs')),
      changeDocuments(changesPath, true),
      changeDocuments(path.join(changesPath, 'archive')),
    ]);
    groups.push({ directory, name: path.basename(directory) || directory,
      relativePath: path.relative(workspace, directory) || '.', specs, changes, archive });
  }
  while (pending.length) {
    const directory = pending.pop();
    const entries = await directoryEntries(directory);
    if (entries.some(entry => entry.name === 'openspec' && entry.isDirectory())) {
      await add(directory, path.join(directory, 'openspec'));
    }
    for (const entry of entries.reverse()) {
      if (entry.isDirectory() && !entry.name.startsWith('.') && !ignored.has(entry.name.toLowerCase())) {
        pending.push(path.join(directory, entry.name));
      }
    }
  }
  if (!groups.length && inherited && path.dirname(inherited) !== workspace) {
    await add(path.dirname(inherited), inherited);
  }
  return groups;
}
class SkillRegistry {
  constructor(onChange, githubRoot = path.join(os.homedir(), '.agent-arsenal', 'github-skills')) {
    this.onChange = onChange;
    this.githubRoot = githubRoot;
    this.watcher = null;
  }
  async load(project) {
    const global = await listSkills(path.join(os.homedir(), '.agent-arsenal', 'skills'), 'global');
    const local = project ? await listSkills(path.join(project, '.arsenal', 'skills'), 'project') : [];
    /** @type {Map<string, any>} */
    const merged = new Map(builtin.map(s => [s.id, { ...s, scope: 'built-in' }]));
    for (const skill of await listSkills(path.join(__dirname, '../../resources/skills'), 'built-in')) {
      if (skill.id === 'openspec-brownfield') merged.set(skill.id, { ...skill, name: 'OpenSpec Brownfield', category: 'Spec-Driven Development' });
    }
    for (const repo of await directoryEntries(this.githubRoot)) {
      if (!repo.isDirectory() || repo.name.startsWith('.')) continue;
      const directory = path.join(this.githubRoot, repo.name);
      for (const item of await directoryEntries(directory)) {
        if (!item.isDirectory()) continue;
        const skillDirectory = path.join(directory, item.name);
        try {
          const { name, repository, manifest } = JSON.parse(await fs.readFile(path.join(skillDirectory, '.arsenal-import.json'), 'utf8'));
          if (!skillManifestNames.includes(manifest) || typeof name !== 'string' || typeof repository !== 'string') continue;
          const skill = await readSkill(path.join(skillDirectory, manifest), 'global', name);
          if (!skill?.instructions) continue;
          const id = `github:${repo.name}:${item.name}`;
          merged.set(id, { ...skill, id, skillDirectory, repository });
        } catch { /* Ignore incomplete imports. */ }
      }
    }
    for (const skill of [...global, ...local]) merged.set(skill.id, skill);
    return [...merged.values()];
  }
  watch(project) {
    if (this.watcher) this.watcher.close();
    const paths = [path.join(os.homedir(), '.agent-arsenal', 'skills')];
    if (project) paths.push(path.join(project, '.arsenal', 'skills'), path.join(project, 'openspec'), path.join(project, '.specstory', 'history'));
    this.watcher = chokidar.watch(paths, { ignoreInitial: true, awaitWriteFinish: { stabilityThreshold: 250 } }).on('all', () => this.onChange());
  }
}
module.exports = { SkillRegistry, getWorkspaceSpecs, readSkill, skillManifestNames };
