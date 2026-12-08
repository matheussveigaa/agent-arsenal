const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { pathToFileURL } = require('node:url');
const { openConversationLink, resolveWorkspaceFiles } = require('../../electron/services/conversation-links.cjs');

test('resolves chat links to embedded code editor for openable workspace files and OS handler otherwise', async t => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-links-'));
  const project = path.join(base, 'project');
  const outsideFile = path.join(base, 'outside.txt');
  await fs.mkdir(project);
  await fs.writeFile(outsideFile, 'Outside content');
  t.after(() => fs.rm(base, { recursive: true, force: true }));

  const file = path.join(project, 'source #1.md');
  const binaryFile = path.join(project, 'logo.png');
  const folder = path.join(project, 'source folder');
  await fs.writeFile(file, 'Example\nline 2\n');
  await fs.writeFile(binaryFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
  await fs.mkdir(folder);

  const dispatch = [];
  const shell = {
    openExternal: target => dispatch.push(['browser', target]),
    openPath: target => { dispatch.push(['folder', target]); return ''; },
    showItemInFolder: target => dispatch.push(['file', target]),
  };

  const fileUrl = pathToFileURL(file);
  const outsideUrl = pathToFileURL(outsideFile);
  const web = 'https://example.com/chat?query=value#section';

  assert.deepEqual(await openConversationLink(shell, project, web), { kind: 'external' });
  assert.deepEqual(await openConversationLink(shell, project, 'source%20folder/'), { kind: 'folder' });
  assert.deepEqual(await openConversationLink(shell, project, fileUrl.href + '#L7-L10'), {
    kind: 'code',
    path: 'source #1.md',
    line: 7,
    endLine: 10,
  });
  assert.deepEqual(await openConversationLink(shell, project, fileUrl.pathname + ':7:2'), {
    kind: 'code',
    path: 'source #1.md',
    line: 7,
    column: 2,
  });
  assert.deepEqual(await openConversationLink(shell, project, 'source%20%231.md#L7'), {
    kind: 'code',
    path: 'source #1.md',
    line: 7,
  });
  assert.deepEqual(await openConversationLink(shell, project, 'logo.png'), { kind: 'file' });
  assert.deepEqual(await openConversationLink(shell, project, outsideUrl.href), { kind: 'file' });

  for (const link of ['javascript:alert(1)', 'custom://target', 'file://server/share', '//server/share',
    '%5c%5cserver%5cshare', 'bad%00name', 'missing.md']) {
    await assert.rejects(openConversationLink(shell, project, link));
  }

  assert.deepEqual(dispatch, [
    ['browser', web],
    ['folder', folder],
    ['file', binaryFile],
    ['file', outsideFile],
  ]);
});

test('resolveWorkspaceFiles filters to existing openable workspace files and preserves line references', async t => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-resolve-'));
  const project = path.join(base, 'project');
  const outsideFile = path.join(base, 'secret.txt');
  await fs.mkdir(path.join(project, 'src'), { recursive: true });
  await fs.writeFile(outsideFile, 'secret');
  t.after(() => fs.rm(base, { recursive: true, force: true }));

  const tsFile = path.join(project, 'src', 'app.ts');
  const spacedFile = path.join(project, 'src', 'my file.ts');
  const binFile = path.join(project, 'src', 'image.bin');
  await fs.writeFile(tsFile, 'export const ok = true;\n');
  await fs.writeFile(spacedFile, 'export const spaced = 1;\n');
  await fs.writeFile(binFile, Buffer.from([0, 1, 2, 3]));

  const resolved = await resolveWorkspaceFiles(project, [
    '@src/app.ts',
    'src/app.ts:12:4',
    'src/app.ts#L3-L8',
    '@"src/my file.ts"',
    pathToFileURL(tsFile).href + '#L5',
    'src/image.bin',
    'src',
    'src/missing.ts',
    '../secret.txt',
    'https://example.com/src/app.ts',
  ]);

  assert.deepEqual(resolved, {
    '@src/app.ts': { path: 'src/app.ts' },
    'src/app.ts:12:4': { path: 'src/app.ts', line: 12, column: 4 },
    'src/app.ts#L3-L8': { path: 'src/app.ts', line: 3, endLine: 8 },
    '@"src/my file.ts"': { path: 'src/my file.ts' },
    [pathToFileURL(tsFile).href + '#L5']: { path: 'src/app.ts', line: 5 },
  });
});
