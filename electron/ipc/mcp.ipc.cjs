function registerMcpIpc(ipcMain, { mcpManager, emit }) {
  const notify = () => {
    if (typeof emit === 'function') emit({ type: 'mcp-changed' });
  };

  ipcMain.handle('mcp:state', (_, projectPath = null) =>
    mcpManager.listState(typeof projectPath === 'string' && projectPath ? projectPath : null));

  ipcMain.handle('mcp:save', async (_, payload, options = {}) => {
    const server = await mcpManager.upsertServer(payload, options);
    notify();
    const state = await mcpManager.listState(payload?.projectPath || options?.projectPath || null);
    return { server, state };
  });

  ipcMain.handle('mcp:toggle', async (_, id, enabled, projectPath = null) => {
    const server = await mcpManager.toggleServer(id, enabled);
    notify();
    const state = await mcpManager.listState(projectPath);
    return { server, state };
  });

  ipcMain.handle('mcp:remove', async (_, id, projectPath = null) => {
    const result = await mcpManager.removeServer(id);
    notify();
    const state = await mcpManager.listState(projectPath);
    return { result, state };
  });

  ipcMain.handle('mcp:sync', async (_, id, providerIds = null, projectPath = null) => {
    const server = await mcpManager.syncServer(id, Array.isArray(providerIds) ? providerIds : undefined);
    notify();
    const state = await mcpManager.listState(projectPath);
    return { server, state };
  });

  ipcMain.handle('mcp:sync-all', async (_, projectPath = null) => {
    const state = await mcpManager.syncAllServers(typeof projectPath === 'string' && projectPath ? projectPath : null);
    notify();
    return state;
  });

  ipcMain.handle('mcp:test', (_, idOrPayload) => mcpManager.testServer(idOrPayload));

  ipcMain.handle('mcp:discover', (_, projectPath = null) =>
    mcpManager.discoverCliServers(typeof projectPath === 'string' && projectPath ? projectPath : null));

  ipcMain.handle('mcp:import', async (_, item, options = {}) => {
    const server = await mcpManager.importDiscoveredServer(item, options);
    notify();
    const state = await mcpManager.listState(options?.projectPath || null);
    return { server, state };
  });
}

module.exports = { registerMcpIpc };
