const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { pathToFileURL } = require('node:url');
const { openConversationLink } = require('../../electron/services/conversation-links.cjs');

test('resolves chat links through the appropriate operating system handler', async t => {
  const project = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-links-'));
  t.after(() => fs.rm(project, { recursive: true, force: true }));
  const file = path.join(project, 'source #1.md');
  const folder = path.join(project, 'source folder');
  await fs.writeFile(file, 'Example');
  await fs.mkdir(folder);
  const dispatch = [];
  const shell = {
    openExternal: target => dispatch.push(['browser', target]),
    openPath: target => { dispatch.push(['folder', target]); return ''; },
    showItemInFolder: target => dispatch.push(['file', target]),
  };
  const fileUrl = pathToFileURL(file);
  const web = 'https://example.com/chat?query=value#section';
  for (const link of [web, 'source%20folder/', fileUrl.href + '#L7-L10', fileUrl.pathname + ':7:2', 'source%20%231.md#L7']) {
    await openConversationLink(shell, project, link);
  }
  for (const link of ['javascript:alert(1)', 'custom://target', 'file://server/share', '//server/share',
    '%5c%5cserver%5cshare', 'bad%00name', 'missing.md']) {
    await assert.rejects(openConversationLink(shell, project, link));
  }
  assert.deepEqual(dispatch, [['browser', web], ['folder', folder], ['file', file], ['file', file], ['file', file]]);
});
