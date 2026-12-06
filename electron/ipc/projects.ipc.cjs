const fs = require('node:fs');
const path = require('node:path');

function registerProjectsIpc(ipcMain, ctx) {
  const { dialog, projectStore, activateProject, snapshot, activeMemoryRuns, deletingSessions, clearProject, getWindow } = ctx;

  ipcMain.handle('project:choose', async () => {
    const result = await dialog.showOpenDialog(getWindow(), { properties: ['openDirectory', 'multiSelections'] });
    if (!result.canceled && result.filePaths[0]) {
      const added = result.filePaths.map(directory => fs.realpathSync(directory));
      await activateProject(added[0]);
      await projectStore().select(added[0], added);
    }
    return snapshot();
  });

  ipcMain.handle('project:select', async (_, expected) => {
    const saved = await projectStore().load();
    if (!saved.projects.some(item => item.directory === expected) || !fs.existsSync(expected)) {
      throw new Error('O projeto salvo está indisponível.');
    }
    await activateProject(expected);
    await projectStore().select(expected);
    return snapshot();
  });

  ipcMain.handle('project:remember', (_, expected, contextId, agentId) => {
    if (typeof expected !== 'string' || !path.isAbsolute(expected) || typeof contextId !== 'string'
      || !/^(geral|[a-f0-9-]{36})$/.test(contextId) || (agentId && (typeof agentId !== 'string' || !/^[a-f0-9-]{36}$/.test(agentId)))) {
      throw new Error('Seleção inválida.');
    }
    if (deletingSessions.has(agentId)) return;
    return projectStore().remember(expected, contextId, agentId || undefined).then(() => undefined);
  });

  ipcMain.handle('terminal:visibility', (_, expected, id, hidden) => {
    if (typeof expected !== 'string' || !path.isAbsolute(expected)
      || typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id) || typeof hidden !== 'boolean') {
      throw new Error('Terminal inválido.');
    }
    if (deletingSessions.has(id)) throw new Error('A sessão está sendo excluída.');
    return projectStore().setTerminalHidden(expected, id, hidden).then(() => undefined);
  });

  ipcMain.handle('project:remove', async (_, expected) => {
    const saved = await projectStore().load();
    if (!saved.projects.some(item => item.directory === expected)) return snapshot();
    if ([...activeMemoryRuns.values()].some(run => run.directory === expected)) {
      throw new Error('Encerre os agentes deste projeto antes de removê-lo da lista.');
    }
    await projectStore().remove(expected);
    clearProject(expected);
    return snapshot();
  });

  ipcMain.handle('workspace:snapshot', snapshot);
}

module.exports = { registerProjectsIpc };
