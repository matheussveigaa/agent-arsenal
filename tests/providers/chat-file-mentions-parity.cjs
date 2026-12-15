const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const { pathToFileURL } = require('node:url');
const ts = require('typescript');
const { openConversationLink, resolveWorkspaceFiles } = require('../../electron/services/conversation-links.cjs');
const { readWorkspaceFile } = require('../../electron/services/code-workspace.cjs');
const { getProviderMetadata, listProviderIds } = require('../../electron/providers/registry.cjs');

function loadChatPaths() {
  const filePath = path.join(__dirname, '../../src/features/orchestrator/chat-paths.ts');
  const source = fsSync.readFileSync(filePath, 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const mod = { exports: {} };
  vm.runInThisContext(`(function(exports, module) {\n${outputText}\n})`, { filename: filePath })(mod.exports, mod);
  return mod.exports;
}

test('paridade entre provedores: menções e links de arquivos abrem igualmente no editor embutido', async t => {
  const project = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-mention-parity-'));
  t.after(() => fs.rm(project, { recursive: true, force: true }));

  await fs.mkdir(path.join(project, 'src'), { recursive: true });
  const targetFile = path.join(project, 'src', 'feature.ts');
  const binaryFile = path.join(project, 'src', 'icon.png');
  await fs.writeFile(targetFile, 'export function run() {\n  return "ok";\n}\n');
  await fs.writeFile(binaryFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0a]));

  const providers = listProviderIds();
  assert.deepEqual(providers.slice().sort(), ['antigravity', 'claude', 'codex']);

  const { formatDisplayPath, shortenPathsInText, formatFileMentionDisplay } = loadChatPaths();

  const resultsByProvider = {};
  for (const providerId of providers) {
    assert.ok(getProviderMetadata(providerId), `provedor ${providerId} registrado`);
    const dispatch = [];
    const shell = {
      openExternal: target => dispatch.push(['external', target]),
      openPath: target => { dispatch.push(['folder', target]); return ''; },
      showItemInFolder: target => dispatch.push(['file', target]),
    };

    const relativeLink = await openConversationLink(shell, project, 'src/feature.ts:2:3');
    const fileUrlLink = await openConversationLink(shell, project, pathToFileURL(targetFile).href + '#L1-L3');
    const binaryLink = await openConversationLink(shell, project, 'src/icon.png');
    const mentioned = await resolveWorkspaceFiles(project, ['@src/feature.ts', 'src/feature.ts:2', 'src/icon.png', 'src/nope.ts']);
    const openedContent = await readWorkspaceFile(project, relativeLink.path);
    const displayFromFileUrl = formatDisplayPath(pathToFileURL(targetFile).href + '#L1-L3', project);
    const mentionDisplay = formatFileMentionDisplay('src/feature.ts:2', mentioned['src/feature.ts:2'], project);
    const shortenedSummary = shortenPathsInText(`Editar ${targetFile} (${providerId})`, project);

    resultsByProvider[providerId] = {
      relativeLink,
      fileUrlLink,
      binaryLink,
      mentioned,
      openedPath: openedContent.path,
      openedLanguage: openedContent.language,
      openedBinary: openedContent.binary,
      displayFromFileUrl,
      mentionDisplay,
      shortenedSummaryWithoutProvider: shortenedSummary.replace(providerId, '<provider>'),
      dispatch,
    };
  }

  for (const providerId of providers) {
    assert.deepEqual(resultsByProvider[providerId], resultsByProvider.claude, `paridade de ${providerId} com claude`);
  }
  assert.equal(resultsByProvider.claude.relativeLink.kind, 'code');
  assert.equal(resultsByProvider.claude.relativeLink.path, 'src/feature.ts');
  assert.equal(resultsByProvider.claude.relativeLink.line, 2);
  assert.equal(resultsByProvider.claude.relativeLink.column, 3);
  assert.equal(resultsByProvider.claude.binaryLink.kind, 'file');
  assert.equal(resultsByProvider.claude.displayFromFileUrl.compact, 'src/feature.ts:1-3');
  assert.equal(resultsByProvider.claude.mentionDisplay.compact, 'src/feature.ts:2');
  assert.equal(resultsByProvider.claude.shortenedSummaryWithoutProvider, 'Editar src/feature.ts (<provider>)');
  assert.deepEqual(resultsByProvider.claude.dispatch, [['file', binaryFile]]);
});
