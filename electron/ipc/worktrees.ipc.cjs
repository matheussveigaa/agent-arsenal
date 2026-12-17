const fs = require('node:fs');
const worktrees = require('../services/worktrees.cjs');
const { githubPr } = require('../services/github-pr.cjs');
const memory = require('../services/contexts.cjs');

function registerWorktreesIpc(ipcMain, deps) {
  const {
    app,
    shell,
    sessions,
    selectedMemory,
    getProject,
    contextChanged,
  } = deps;

  function resolveProject(expected) {
    const current = getProject();
    if (!current || (expected && expected !== current) || !fs.existsSync(current)) {
      throw new Error('Selecione um projeto válido.');
    }
    return current;
  }

  async function collectKnownSessions(projectDir) {
    const known = [];
    const seen = new Set();
    for (const [id, session] of sessions.entries()) {
      if (session.directory !== projectDir || !session.worktree?.path) continue;
      seen.add(id);
      known.push({
        id,
        name: session.name,
        task: session.task,
        contextId: session.contextId,
        live: !session.exited,
        worktree: session.worktree,
      });
    }
    try {
      const storage = selectedMemory(projectDir);
      const contexts = await memory.listContexts(storage);
      for (const ctx of contexts) {
        const detail = await memory.getContext(storage, ctx.id);
        for (const agent of detail.agents) {
          if (seen.has(agent.id) || !agent.worktree?.path) continue;
          seen.add(agent.id);
          known.push({
            id: agent.id,
            name: agent.agent,
            task: agent.task,
            contextId: ctx.id,
            live: Boolean(agent.live),
            worktree: agent.worktree,
          });
        }
      }
    } catch {
      // storage might not be open yet
    }
    return known;
  }

  ipcMain.handle('worktree:inspect', async (_, expected) => {
    const projectDir = resolveProject(expected);
    return worktrees.inspectGitRepository(projectDir);
  });

  ipcMain.handle('worktree:list', async (_, expected) => {
    const projectDir = resolveProject(expected);
    const knownSessions = await collectKnownSessions(projectDir);
    return worktrees.listWorktrees({
      projectDir,
      storageRoot: app.getPath('userData'),
      knownSessions,
    });
  });

  ipcMain.handle('worktree:save-config', async (_, expected, config) => {
    const projectDir = resolveProject(expected);
    return worktrees.saveWorktreeConfig(projectDir, config);
  });

  ipcMain.handle('worktree:pr-summary', async (_, expected, targetPath) =>
    githubPr.readSummary(await worktrees.registeredWorktreePath(resolveProject(expected), targetPath)));
  ipcMain.handle('worktree:pr-details', async (_, expected, targetPath) =>
    githubPr.readDetails(await worktrees.registeredWorktreePath(resolveProject(expected), targetPath)));
  ipcMain.handle('worktree:pr-create', async (_, expected, targetPath, input) =>
    githubPr.create(await worktrees.registeredWorktreePath(resolveProject(expected), targetPath), input));

  ipcMain.handle('worktree:open-pr', async (_, expected, worktreePath, branch, baseBranch, push) => {
    const result = await worktrees.prepareWorktreePr({ projectDir: resolveProject(expected), worktreePath, branch, baseBranch, push });
    await shell.openExternal(result.url);
    return result;
  });

  ipcMain.handle('worktree:open-folder', async (_, targetPath) => {
    if (typeof targetPath !== 'string' || !fs.existsSync(targetPath)) {
      throw new Error('A pasta da worktree não existe.');
    }
    const failure = await shell.openPath(targetPath);
    if (failure) throw new Error(failure);
  });

  ipcMain.handle('worktree:open-terminal', async (_, targetPath) => {
    worktrees.openExternalTerminal(targetPath);
  });

  ipcMain.handle('worktree:merge', async (_, expected, worktreePath, branch, targetBranch, mode) => {
    const projectDir = resolveProject(expected);
    const result = await worktrees.mergeWorktree({ projectDir, worktreePath, branch, targetBranch, mode });
    contextChanged();
    return result;
  });

  ipcMain.handle('worktree:remove', async (_, expected, worktreePath, branch, force = false, deleteBranch = false) => {
    const projectDir = resolveProject(expected);
    // Block removal if an active running session is currently using this worktree (unless force)
    for (const session of sessions.values()) {
      if (!session.exited && session.worktree?.path && worktrees.isSameOrInside(worktreePath, session.worktree.path)) {
        if (!force) throw new Error('Encerre a sessão ativa vinculada a esta worktree antes de removê-la.');
      }
    }
    const result = await worktrees.removeWorktree({ projectDir, worktreePath, branch, force, deleteBranch });
    contextChanged();
    return result;
  });
}

module.exports = { registerWorktreesIpc };
