const fs = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const { buildWorkflowExportPayload, defaultWorkflowExportFilename } = require('../services/workflows.cjs');

function registerWorkflowsIpc(ipcMain, { workflowStore, dialog, getWindow, writeFile = fs.writeFile, generateWorkflow, getProject }) {
  const activeGenerations = new Map();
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
  ipcMain.handle('workflows:generate', async (_, input = {}) => {
    if (typeof generateWorkflow !== 'function') {
      throw new Error('Geração de workflow por IA não está disponível neste ambiente.');
    }
    const requestId = typeof input?.requestId === 'string' && input.requestId.trim()
      ? input.requestId.trim().slice(0, 100)
      : randomUUID();
    const previous = activeGenerations.get(requestId);
    if (previous) previous.abort(new Error('Solicitação substituída.'));
    const controller = new AbortController();
    activeGenerations.set(requestId, controller);
    try {
      const projectDir = input?.project !== undefined ? input.project : getProject?.();
      return await generateWorkflow({
        ...input,
        requestId,
        projectDir,
        signal: controller.signal,
      });
    } finally {
      if (activeGenerations.get(requestId) === controller) {
        activeGenerations.delete(requestId);
      }
    }
  });
  ipcMain.handle('workflows:generate-cancel', (_, requestId) => {
    if (typeof requestId !== 'string' || !requestId.trim()) return { canceled: false };
    const controller = activeGenerations.get(requestId.trim());
    if (!controller) return { canceled: false };
    controller.abort(new Error('Geração de workflow cancelada.'));
    return { canceled: true };
  });
}

module.exports = { registerWorkflowsIpc };
