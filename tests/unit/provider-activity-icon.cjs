const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { test } = require('node:test');
const { createElement } = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const ts = require('typescript');

const root = path.resolve(__dirname, '../..');
const file = path.join(root, 'src/shared/ui/providers.tsx');
const source = fs.readFileSync(file, 'utf8').replaceAll('import.meta.url', JSON.stringify(pathToFileURL(file).href));
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
});
const loaded = { exports: {} };
const registry = {
  ...require('../../shared/providers.json'),
  future: { id: 'future', displayName: 'Novo provedor' },
};
const imports = { './controls': {}, '../../../shared/providers.json': { default: registry } };
new Function('module', 'exports', 'require', outputText)(loaded, loaded.exports, id => imports[id] ?? require(id));
const { ProviderActivityIcon } = loaded.exports;

const artwork = {
  claude: /data-glyph="✳"/,
  codex: /<img[^>]+src="[^"]*codex-icon\.png"/,
  antigravity: /<img[^>]+src="[^"]*antigravity-icon\.svg"/,
  future: /<svg\b/,
};
for (const [id, expectedIcon] of Object.entries(artwork)) {
  for (const state of ['idle', 'running', 'approval', 'question']) {
    test(`${id}: ícone decorativo no estado ${state}`, () => {
      for (const size of ['sm', 'md']) {
        const html = renderToStaticMarkup(createElement(ProviderActivityIcon, { id, state, size, className: 'custom-icon' }));
        const opening = html.match(/<span\b[^>]*>/)?.[0] ?? '';
        assert.match(opening, new RegExp(`class="[^"]*ui-provider-activity-icon--${size} custom-icon"`));
        assert.match(opening, new RegExp(`data-provider="${id}"`));
        assert.match(opening, new RegExp(`data-activity-state="${state}"`));
        assert.match(opening, /aria-hidden="true"/);
        assert.match(html, expectedIcon);
      }
    });
  }
}

test('Cores semânticas dos provedores e preferência por movimento reduzido', () => {
  const base = fs.readFileSync(path.join(root, 'src/shared/styles/base.css'), 'utf8');
  assert.match(base, /--provider-claude:\s*#d19b7e;/);
  assert.match(base, /--provider-codex:\s*#b5d6ba;/);
  assert.match(base, /--provider-antigravity:\s*#a8d5ff;/);
  assert.match(base, /--provider-default:\s*var\(--accent\);/);

  for (const [stylesheet, selector] of [
    ['src/shared/ui/ui.css', /\.ui-provider-activity-icon\[data-activity-state="running"\]::before/],
    ['src/features/orchestrator/orchestrator.css', /\.conversation-status\[data-activity-state="running"\]::before/],
  ]) {
    const css = fs.readFileSync(path.join(root, stylesheet), 'utf8');
    const reducedMotion = css.match(/@media \(prefers-reduced-motion: reduce\)\s*\{([^}]*animation:\s*none;)/)?.[1] ?? '';
    assert.match(reducedMotion, selector, stylesheet);
  }
});
