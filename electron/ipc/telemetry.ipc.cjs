const fs = require('node:fs/promises');
const path = require('node:path');

function registerTelemetryIpc(ipcMain, { telemetryService, shell, getWindow }) {
  function assertMainFrame(event) {
    const win = getWindow?.();
    if (win && event.senderFrame !== win.webContents.mainFrame) {
      throw new Error('Origem inválida.');
    }
  }

  // Padrão: devolve o último estado em cache na hora e revalida em background (stale-while-revalidate).
  // `{ force: true }` espera uma varredura incremental completa (botão "Atualizar agora").
  ipcMain.handle('telemetry:snapshot', (event, options) => {
    assertMainFrame(event);
    return options?.force === true ? telemetryService.getSnapshot() : telemetryService.getCachedSnapshot();
  });

  ipcMain.handle('telemetry:refresh-limits', event => {
    assertMainFrame(event);
    return telemetryService.refreshLimits();
  });

  ipcMain.handle('telemetry:open-path', async (event, targetPath) => {
    assertMainFrame(event);
    if (typeof targetPath !== 'string' || !targetPath.trim()) {
      throw new Error('Informe um caminho válido.');
    }
    const resolved = path.resolve(targetPath);
    if (!telemetryService.isAllowedPath(resolved)) {
      throw new Error('Este caminho não pertence às pastas de configuração ou memória do Agent Arsenal.');
    }
    let stat;
    try {
      stat = await fs.lstat(resolved);
    } catch (error) {
      if (error.code === 'ENOENT') throw new Error('Esta pasta ou arquivo ainda não foi criado.');
      throw error;
    }
    if (stat.isDirectory()) {
      const errorMessage = await shell.openPath(resolved);
      if (errorMessage) throw new Error(errorMessage);
    } else {
      shell.showItemInFolder(resolved);
    }
  });
}

module.exports = { registerTelemetryIpc };
