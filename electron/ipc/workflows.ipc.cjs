function registerWorkflowsIpc(ipcMain, { workflowStore }) {
  ipcMain.handle('workflows:list', () => workflowStore.list());
  ipcMain.handle('workflows:save', (_, workflow) => workflowStore.save(workflow));
  ipcMain.handle('workflows:remove', (_, id) => workflowStore.remove(id));
}

module.exports = { registerWorkflowsIpc };
