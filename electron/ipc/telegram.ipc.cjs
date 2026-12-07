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
      forumChatId: patch.forumChatId === null || Number.isInteger(patch.forumChatId) ? patch.forumChatId : undefined,
      forumChatTitle: typeof patch.forumChatTitle === 'string' ? patch.forumChatTitle : undefined,
      autoTopics: typeof patch.autoTopics === 'boolean' ? patch.autoTopics : undefined,
    });
    const next = await configStore.getPublicConfig();
    const shouldRestart = patch.enabled !== undefined || patch.token !== undefined || patch.clearToken === true;
    if (shouldRestart) {
      if (next.enabled && next.hasToken) await botService.start();
      else await botService.stop();
    }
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
