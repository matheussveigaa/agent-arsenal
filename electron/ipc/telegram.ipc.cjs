function registerTelegramIpc(ipcMain, { configStore, botService, drivers }) {
  async function fullState() {
    const config = await configStore.getPublicConfig();
    return {
      ...config,
      status: botService.getStatus(),
    };
  }

  ipcMain.handle('telegram:state', () => fullState());

  ipcMain.handle('telegram:save', async (_, patch) => {
    if (!patch || typeof patch !== 'object') throw new Error('Configuração inválida.');
    if (patch.defaultDriver !== undefined && !Object.hasOwn(drivers, patch.defaultDriver)) {
      throw new Error('Provedor padrão inválido.');
    }
    await configStore.updateConfig({
      enabled: typeof patch.enabled === 'boolean' ? patch.enabled : undefined,
      token: typeof patch.token === 'string' ? patch.token : undefined,
      clearToken: patch.clearToken === true,
      defaultDriver: typeof patch.defaultDriver === 'string' ? patch.defaultDriver : undefined,
    });
    const next = await configStore.getPublicConfig();
    if (next.enabled && next.hasToken) await botService.start();
    else await botService.stop();
    return fullState();
  });

  ipcMain.handle('telegram:create-pair-code', async () => {
    configStore.createPairCode();
    return fullState();
  });

  ipcMain.handle('telegram:remove-user', async (_, userId) => {
    await configStore.removeUser(userId);
    return fullState();
  });
}

module.exports = { registerTelegramIpc };
