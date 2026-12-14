function registerShellTerminalIpc(ipcMain, { shellTerminal, getProject }) {
  ipcMain.handle('shell:profiles', () => shellTerminal.listProfiles());
  ipcMain.handle('shell:list', () => shellTerminal.list());
  ipcMain.handle('shell:create', (_, options = {}) => shellTerminal.create({
    ...options,
    project: options?.project ?? getProject?.() ?? undefined,
  }));
  ipcMain.handle('shell:rename', (_, id, title) => shellTerminal.rename(id, title));
  ipcMain.handle('shell:kill', (_, id) => shellTerminal.kill(id));

  ipcMain.on('shell:attach', (_, id) => shellTerminal.attach(id));
  ipcMain.on('shell:written', (_, id) => shellTerminal.written(id));
  ipcMain.on('shell:detach', (_, id) => shellTerminal.detach(id));
  ipcMain.on('shell:write', (_, id, data) => shellTerminal.write(id, data));
  ipcMain.on('shell:resize', (_, id, cols, rows) => shellTerminal.resize(id, cols, rows));
}

module.exports = { registerShellTerminalIpc };
