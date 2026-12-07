const fs = require('node:fs/promises');
const { buildWorkflowExportPayload, defaultWorkflowExportFilename } = require('../services/workflows.cjs');

function registerWorkflowsIpc(ipcMain, { workflowStore, dialog, getWindow, writeFile = fs.writeFile }) {
  ipcMain.handle('workflows:list', () => workflowStore.list());
  ipcMain.handle('workflows:save', (_, workflow) => workflowStore.save(workflow));
  ipcMain.handle('workflows:remove', (_, id) => workflowStore.remove(id));
  ipcMain.handle('workflows:export', async (_, workflow) => {
    const payload = buildWorkflowExportPayload(workflow);
    const owner = typeof getWindow === 'function' ? getWindow() : undefined;
    const options = {
      title: 'Exportar workflow como JSON',
      defaultPath: defaultWorkflowExportFilename(payload.workflow.name),
      filters: [{ name: 'Workflow JSON', extensions: ['json'] }],
    };
    const result = owner
      ? await dialog.showSaveDialog(owner, options)
      : await dialog.showSaveDialog(options);
    if (result.canceled || !result.filePath) return { canceled: true };
    await writeFile(result.filePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    return { canceled: false, filePath: result.filePath };
  });
}

module.exports = { registerWorkflowsIpc };
