const { getWorkspaceSpecs } = require('../services/registry.cjs');
const { importGithubSkills } = require('../services/github-skills.cjs');
const { findOpenSpec, initializeOpenSpec } = require('../services/openspec.cjs');
const { openConversationLink, resolveWorkspaceFiles } = require('../services/conversation-links.cjs');
const { listWorkspaceDir, searchWorkspaceFiles, readWorkspaceFile, writeWorkspaceFile, readGitOriginal } = require('../services/code-workspace.cjs');

function registerWorkspaceIpc(ipcMain, ctx) {
  const { shell, registry, emit, snapshot, selectedMemory, getProject, getWindow } = ctx;

  function assertProject(expected, message = 'A pasta selecionada mudou.') {
    const current = getProject();
    if (!current || current !== expected) throw new Error(message);
    return current;
  }

  ipcMain.handle('conversation:open-link', (event, expected, href) => {
    if (event.senderFrame !== getWindow()?.webContents.mainFrame) throw new Error('Origem inválida.');
    selectedMemory(expected);
    return openConversationLink(shell, expected, href);
  });

  ipcMain.handle('skills:import-github', async (_, repository) => {
    const result = await importGithubSkills(repository, registry.githubRoot);
    emit({ type: 'workspace-changed' });
    return { ...result, snapshot: await snapshot() };
  });

  ipcMain.handle('openspec:workspace', async (_, expected) => {
    assertProject(expected);
    return getWorkspaceSpecs(expected, await findOpenSpec(expected));
  });

  ipcMain.handle('openspec:initialize', async (_, expectedProject) => {
    const current = assertProject(expectedProject, 'O projeto selecionado foi alterado.');
    const status = await initializeOpenSpec(current);
    emit({ type: 'workspace-changed' });
    return { status, snapshot: await snapshot() };
  });

  ipcMain.handle('code:list', async (_, expected, relativePath = '') => {
    assertProject(expected);
    return listWorkspaceDir(expected, relativePath);
  });

  ipcMain.handle('code:search', async (_, expected, query = '') => {
    assertProject(expected);
    return searchWorkspaceFiles(expected, query);
  });

  ipcMain.handle('code:read', async (_, expected, relativePath) => {
    assertProject(expected);
    return readWorkspaceFile(expected, relativePath);
  });

  ipcMain.handle('code:write', async (_, expected, relativePath, content) => {
    assertProject(expected);
    return writeWorkspaceFile(expected, relativePath, content);
  });

  ipcMain.handle('code:git-original', async (_, expected, relativePath) => {
    assertProject(expected);
    return readGitOriginal(expected, relativePath);
  });

  ipcMain.handle('code:resolve-files', async (_, expected, candidates = []) => {
    assertProject(expected);
    return resolveWorkspaceFiles(expected, candidates);
  });
}

module.exports = { registerWorkspaceIpc };
