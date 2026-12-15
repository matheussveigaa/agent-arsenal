const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const ts = require('typescript');

function loadChatPaths() {
  const filePath = path.join(__dirname, '../../src/features/orchestrator/chat-paths.ts');
  const source = fs.readFileSync(filePath, 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  });
  const mod = { exports: {} };
  const fn = vm.runInThisContext(`(function(exports, module) {\n${outputText}\n})`, { filename: filePath });
  fn(mod.exports, mod);
  return mod.exports;
}

test('formatDisplayPath normaliza caminhos dentro do projeto (Windows, POSIX, file:// e linhas)', () => {
  const { formatDisplayPath } = loadChatPaths();

  const winProject = 'C:\\Users\\veiga\\repos\\agent-arsenal';
  const winInside = formatDisplayPath(
    'c:/Users/veiga/repos/agent-arsenal/src\\features\\workflows\\workflows.tsx#L10-L20',
    winProject,
  );
  assert.deepEqual(winInside, {
    name: 'workflows.tsx',
    dir: 'src/features/workflows',
    compact: 'src/features/workflows/workflows.tsx:10-20',
    relative: 'src/features/workflows/workflows.tsx',
    full: 'c:/Users/veiga/repos/agent-arsenal/src/features/workflows/workflows.tsx:10-20',
    lineLabel: ':10-20',
    isExternal: false,
    isAbsolute: true,
  });

  const fileUrlInside = formatDisplayPath(
    'file:///C:/Users/veiga/repos/agent-arsenal/docs/Meu%20Guia.md#L12C4',
    winProject,
  );
  assert.deepEqual(fileUrlInside, {
    name: 'Meu Guia.md',
    dir: 'docs',
    compact: 'docs/Meu Guia.md:12:4',
    relative: 'docs/Meu Guia.md',
    full: 'C:/Users/veiga/repos/agent-arsenal/docs/Meu Guia.md:12:4',
    lineLabel: ':12:4',
    isExternal: false,
    isAbsolute: true,
  });

  const posixProject = '/home/dev/agent-arsenal';
  const posixInside = formatDisplayPath('/home/dev/agent-arsenal/src/app/App.tsx:42:3', posixProject);
  assert.equal(posixInside.relative, 'src/app/App.tsx');
  assert.equal(posixInside.compact, 'src/app/App.tsx:42:3');
  assert.equal(posixInside.isExternal, false);
  assert.equal(posixInside.isAbsolute, true);
});

test('formatDisplayPath encurta caminhos externos de worktrees e repositórios sem vazar prefixos de usuário', () => {
  const { formatDisplayPath } = loadChatPaths();
  const project = 'C:/Users/veiga/repos/main';

  const worktree = formatDisplayPath(
    'C:/Users/veiga/AppData/Roaming/agent-arsenal/worktrees/24778ad13c6fa70b/feat-branch/tests/e2e/workflow-generator-ui.cjs:88',
    project,
  );
  assert.equal(worktree.name, 'workflow-generator-ui.cjs');
  assert.equal(worktree.dir, '…/tests/e2e');
  assert.equal(worktree.compact, '…/tests/e2e/workflow-generator-ui.cjs:88');
  assert.equal(worktree.isExternal, true);
  assert.equal(worktree.isAbsolute, true);
  assert.equal(worktree.compact.includes('AppData'), false);
  assert.equal(worktree.compact.includes('Users'), false);

  const externalPosix = formatDisplayPath('/home/alice/other-repo/src/foo.ts#L15', '/home/alice/current');
  assert.equal(externalPosix.compact, '…/src/foo.ts:15');
  assert.equal(externalPosix.isExternal, true);

  const genericAppData = formatDisplayPath('C:\\Users\\veiga\\AppData\\Roaming\\vendor\\logs\\agent.log', project);
  assert.equal(genericAppData.compact.includes('Users'), false);
  assert.equal(genericAppData.compact.includes('AppData'), false);
  assert.equal(genericAppData.name, 'agent.log');
  assert.match(genericAppData.compact, /^…\/.*agent\.log$/);
});

test('shortenPathsInText encurta file:// e caminhos absolutos preservando URLs https, comandos e pontuação', () => {
  const { shortenPathsInText } = loadChatPaths();
  const project = 'C:\\workspace\\app';

  assert.equal(shortenPathsInText('Em execução', project), 'Em execução');
  assert.equal(shortenPathsInText('mkdir test-example', project), 'mkdir test-example');

  const input = [
    'Editar C:\\workspace\\app\\src\\index.ts:12.',
    'Veja (file:///C:/Users/bob/worktrees/ab12/feat/tests/e2e/chat.cjs#L5),',
    'também /home/bob/repo/src/util.ts;',
    'e doc em https://example.com/home/user/docs?q=1#top.',
  ].join(' ');

  const shortened = shortenPathsInText(input, project);
  assert.equal(
    shortened,
    'Editar src/index.ts:12. Veja (…/tests/e2e/chat.cjs:5), também …/src/util.ts; e doc em https://example.com/home/user/docs?q=1#top.',
  );

  // Não corrompe destino de links Markdown
  const md = '[Arquivo](file:///C:/Users/bob/worktrees/ab12/feat/tests/e2e/chat.cjs#L5)';
  assert.equal(shortenPathsInText(md, project), md);
});

test('isFileLikeHref e isRawPathLabel distinguem links locais, externos e rótulos humanos', () => {
  const { isFileLikeHref, isRawPathLabel } = loadChatPaths();

  assert.equal(isFileLikeHref('file:///C:/repo/AGENTS.md#L10'), true);
  assert.equal(isFileLikeHref('C:\\repo\\AGENTS.md'), true);
  assert.equal(isFileLikeHref('./pasta%20do%20projeto/'), true);
  assert.equal(isFileLikeHref('AGENTS.md:12'), true);
  assert.equal(isFileLikeHref('https://example.com/path'), false);
  assert.equal(isFileLikeHref('http://localhost:3000'), false);
  assert.equal(isFileLikeHref('javascript:alert(1)'), false);
  assert.equal(isFileLikeHref('#section'), false);
  assert.equal(isFileLikeHref(undefined), false);

  assert.equal(isRawPathLabel('file:///C:/repo/AGENTS.md#L10'), true);
  assert.equal(isRawPathLabel('C:\\Users\\veiga\\AGENTS.md'), true);
  assert.equal(isRawPathLabel('C:/Users/veiga/AGENTS.md'), true);
  assert.equal(isRawPathLabel('/home/alice/repo/src/foo.ts'), true);
  assert.equal(isRawPathLabel('Arquivo absoluto'), false);
  assert.equal(isRawPathLabel('Pasta local'), false);
  assert.equal(isRawPathLabel('workflow-generator-ui.cjs'), false);
  assert.equal(isRawPathLabel('src/foo.ts'), false);
  assert.equal(isRawPathLabel('https://example.com/home/foo'), false);
});

test('formatFileMentionDisplay exibe menções clicáveis compactas sem caminho absoluto', () => {
  const { formatFileMentionDisplay } = loadChatPaths();
  const project = 'C:\\Users\\veiga\\proj';

  const fromAbs = formatFileMentionDisplay(
    'file:///C:/Users/veiga/proj/src/features/orchestrator/orchestrator.tsx#L120',
    { path: 'src/features/orchestrator/orchestrator.tsx', line: 120 },
    project,
  );
  assert.deepEqual(fromAbs, {
    name: 'orchestrator.tsx',
    dir: 'src/features/orchestrator',
    lineLabel: ':120',
    compact: 'src/features/orchestrator/orchestrator.tsx:120',
    title: 'src/features/orchestrator/orchestrator.tsx:120',
  });

  const fromAt = formatFileMentionDisplay(
    '@src/app.ts:4:2',
    { path: 'src/app.ts', line: 4, column: 2 },
    project,
  );
  assert.deepEqual(fromAt, {
    name: 'app.ts',
    dir: 'src',
    lineLabel: ':4:2',
    compact: 'src/app.ts:4:2',
    title: 'src/app.ts:4:2',
  });
});
