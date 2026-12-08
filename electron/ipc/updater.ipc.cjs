const { isAllowedUrl } = require('../services/updater.cjs');

function registerUpdaterIpc(ipcMain, { updaterService, shell }) {
  ipcMain.handle('updater:state', () => updaterService.getState());
  ipcMain.handle('updater:check', () => updaterService.checkForUpdates({ manual: true }));
  ipcMain.handle('updater:download', () => updaterService.downloadUpdate());
  ipcMain.handle('updater:cancel', () => updaterService.cancelDownload());
  ipcMain.handle('updater:install', () => updaterService.installUpdate());
  ipcMain.handle('updater:open-release', () => {
    const { releaseUrl } = updaterService.getState();
    if (releaseUrl && isAllowedUrl(releaseUrl, Boolean(process.env.ARSENAL_UPDATE_FEED_URL))) {
      return shell.openExternal(releaseUrl);
    }
    return undefined;
  });
}

module.exports = { registerUpdaterIpc };
