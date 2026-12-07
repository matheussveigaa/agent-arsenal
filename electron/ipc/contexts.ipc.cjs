const memory = require('../services/contexts.cjs');

function registerContextsIpc(ipcMain, ctx) {
  const { clipboard, sessions, activeMemoryRuns, deletingSessions, selectedMemory, withMemory, withoutMemoryWatcher, contextChanged, handoffPrompt, telemetryHistory } = ctx;

  ipcMain.handle('context:list', (_, expected) => memory.listContexts(selectedMemory(expected)));
  ipcMain.handle('context:read', (_, expected, id) => memory.getContext(selectedMemory(expected), id));

  ipcMain.handle('context:create', async (_, expected, name) => {
    const storage = selectedMemory(expected);
    const context = await withMemory(storage, () => memory.createContext(storage, name));
    contextChanged();
    return context;
  });

  ipcMain.handle('context:save', async (_, expected, id, kind, text) => {
    const storage = selectedMemory(expected);
    await withMemory(storage, () => memory.saveMemory(storage, id, kind, text));
    contextChanged();
  });

  ipcMain.handle('context:save-handoff', async (_, expected, id, sessionId, text) => {
    const storage = selectedMemory(expected);
    await withMemory(storage, () => {
      if (deletingSessions.has(sessionId)) throw new Error('A sessão está sendo excluída.');
      return memory.saveHandoff(storage, id, sessionId, text);
    });
    contextChanged();
  });

  ipcMain.handle('context:trash', (_, expected) => memory.listTrash(selectedMemory(expected)));

  ipcMain.handle('context:archive', async (_, expected, id, action) => {
    const storage = selectedMemory(expected);
    await withMemory(storage, async () => {
      if (action !== 'clear-project' && [...activeMemoryRuns.values(), ...deletingSessions.values()]
        .some(run => run.storage === storage && run.contextId === id)) {
        throw new Error('Encerre as sessões deste contexto antes de limpar a memória.');
      }
      await withoutMemoryWatcher(storage, () => memory.archiveMemory(storage, id, action));
    });
    contextChanged();
  });

  ipcMain.handle('context:restore', async (_, expected, trashId) => {
    const storage = selectedMemory(expected);
    await withMemory(storage, () => withoutMemoryWatcher(storage, () => memory.restoreMemory(storage, trashId)));
    contextChanged();
  });

  ipcMain.handle('context:purge', async (_, expected, trashId) => {
    const storage = selectedMemory(expected);
    await withMemory(storage, () => withoutMemoryWatcher(storage, async () => {
      await telemetryHistory?.recordPurgedTrash(storage, trashId).catch(error => console.warn('Telemetry purge record:', error.message));
      await memory.purgeMemory(storage, trashId);
    }));
    contextChanged();
  });

  ipcMain.handle('agent:archive', async (_, expected, contextId, agentId) => {
    const { output, handoff, ...record } = await memory.readAgent(selectedMemory(expected), contextId, agentId);
    return {
      output: memory.archiveOutput(output),
      result: typeof record.result === 'string' ? record.result : '',
      handoff,
      record: JSON.stringify(record, null, 2),
    };
  });

  ipcMain.handle('context:copy-followup', async (_, id, task) => {
    const session = sessions.get(id);
    if (!session || session.exited || session.mode !== 'interactive') throw new Error('Selecione um terminal interativo em execução.');
    if (typeof task !== 'string' || !task.trim() || task.length > 10000 || task.includes('\0')) throw new Error('Informe uma tarefa com até 10.000 caracteres.');
    const context = await memory.getContext(session.contextStorage, session.contextId, { sessionId: id });
    if (sessions.get(id) !== session || session.exited) throw new Error('O terminal foi encerrado.');
    const { DEFAULT_CAVEMAN_MODE } = require('../services/caveman.cjs');
    clipboard.writeText(memory.buildContextPrompt(context, id, task.trim(), { cavemanMode: session.cavemanMode ?? DEFAULT_CAVEMAN_MODE }));
  });

  ipcMain.handle('handoff:copy', async (_, projectPath, contextId, agentId) => {
    const report = await memory.readAgent(selectedMemory(projectPath), contextId, agentId);
    const result = report.handoff || report.result;
    if (!result || !report.parentId) throw new Error('Este subagente ainda não registrou um resultado.');
    clipboard.writeText(handoffPrompt({ ...report, result }));
  });
}

module.exports = { registerContextsIpc };
