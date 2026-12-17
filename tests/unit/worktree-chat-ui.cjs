const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const { createElement } = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const ts = require('typescript');

function loadWorktreeBar() {
  const originalTs = require.extensions['.ts'];
  const originalTsx = require.extensions['.tsx'];
  const originalCss = require.extensions['.css'];
  const transpile = (module, filename) => {
    const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
      compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS },
      fileName: filename,
    });
    module._compile(outputText, filename);
  };
  require.extensions['.ts'] = transpile;
  require.extensions['.tsx'] = transpile;
  require.extensions['.css'] = () => {};
  try {
    return require('../../src/features/worktrees/worktrees.tsx').SessionWorktreeBar;
  } finally {
    if (originalTs) require.extensions['.ts'] = originalTs;
    else delete require.extensions['.ts'];
    if (originalTsx) require.extensions['.tsx'] = originalTsx;
    else delete require.extensions['.tsx'];
    if (originalCss) require.extensions['.css'] = originalCss;
    else delete require.extensions['.css'];
  }
}

test('barra de worktree do chat renderiza a branch e apenas as ações locais', () => {
  const markup = renderToStaticMarkup(createElement(loadWorktreeBar(), {
    project: '/repo',
    worktree: { path: '/repo/worktrees/teste', branch: 'arsenal/teste', baseBranch: 'main' },
  }));

  assert.match(markup, /title="Branch: arsenal\/teste"/);
  assert.match(markup, /<code[^>]+>\/repo\/worktrees\/teste<\/code>/);
  assert.deepEqual(Array.from(markup.matchAll(/<\/svg> ([^<]+)<\/button>/g), match => match[1]),
    ['Pasta', 'Terminal', 'Remover']);
  assert.equal(Array.from(markup.matchAll(/<button\b/g)).length, 3);

  const withEmbedded = renderToStaticMarkup(createElement(loadWorktreeBar(), {
    project: '/repo',
    worktree: { path: '/repo/worktrees/teste', branch: 'arsenal/teste', baseBranch: 'main' },
    onOpenEmbeddedTerminal: () => {},
  }));
  assert.deepEqual(Array.from(withEmbedded.matchAll(/<\/svg> ([^<]+)<\/button>/g), match => match[1]),
    ['Pasta', 'Shell aqui', 'Terminal', 'Remover']);
  assert.equal(Array.from(withEmbedded.matchAll(/<button\b/g)).length, 4);
});
