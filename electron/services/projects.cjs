const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const key = directory => process.platform === 'win32' ? directory.toLowerCase() : directory;

function createProjectStore(profile) {
  const file = path.join(profile, 'projects.json');
  let queue = Promise.resolve();
  async function load() {
    try {
      const state = JSON.parse(await fs.readFile(file, 'utf8'));
      if (!Array.isArray(state.projects)) throw new Error('O catálogo de projetos está em um formato inválido.');
      return {
        selected: typeof state.selected === 'string' ? state.selected : null,
        projects: state.projects.filter(item => typeof item?.directory === 'string' && path.isAbsolute(item.directory)),
      };
    } catch (error) {
      if (error.code === 'ENOENT') return { selected: null, projects: [] };
      throw error;
    }
  }

  function edit(update) {
    const job = queue.then(async () => {
      const state = await load();
      update(state);
      await fs.mkdir(profile, { recursive: true });
      const temporary = file + '.' + randomUUID() + '.tmp';
      await fs.writeFile(temporary, JSON.stringify(state, null, 2), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      try { await fs.rename(temporary, file); }
      finally { await fs.rm(temporary, { force: true }).catch(console.warn); }
      return state;
    });
    queue = job.then(() => undefined, () => undefined);
    return job;
  }

  return {
    async load() { await queue; return load(); },
    select(directory, added = []) {
      return edit(state => {
        for (const item of added) {
          if (!state.projects.some(project => key(project.directory) === key(item))) state.projects.push({ directory: item });
        }
        if (!state.projects.some(project => key(project.directory) === key(directory))) throw new Error('O projeto não está na lista.');
        state.selected = directory;
      });
    },
    remember(directory, contextId, agentId) {
      return edit(state => {
        const project = state.projects.find(item => key(item.directory) === key(directory));
        if (project) {
          project.contextId = contextId;
          project.agentId = agentId;
        }
      });
    },
    setTerminalHidden(directory, agentId, hidden) {
      return edit(state => {
        const project = state.projects.find(item => key(item.directory) === key(directory));
        if (!project) throw new Error('O projeto não está na lista.');
        const ids = new Set(Array.isArray(project.hiddenTerminals) ? project.hiddenTerminals : []);
        if (hidden) {
          ids.add(agentId);
          if (project.agentId === agentId) delete project.agentId;
        } else {
          ids.delete(agentId);
        }
        if (ids.size) project.hiddenTerminals = [...ids];
        else delete project.hiddenTerminals;
      });
    },
    forgetSession(directory, agentId) {
      return edit(state => {
        const project = state.projects.find(item => key(item.directory) === key(directory));
        if (!project) return;
        if (project.agentId === agentId) delete project.agentId;
        if (Array.isArray(project.hiddenTerminals)) {
          const remaining = project.hiddenTerminals.filter(id => id !== agentId);
          if (remaining.length) project.hiddenTerminals = remaining;
          else delete project.hiddenTerminals;
        }
      });
    },
    remove(directory) {
      return edit(state => {
        state.projects = state.projects.filter(item => key(item.directory) !== key(directory));
        if (state.selected && key(state.selected) === key(directory)) state.selected = null;
      });
    },
  };
}

module.exports = { createProjectStore };
