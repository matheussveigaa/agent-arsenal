const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '../../src');
const files = fs.readdirSync(root, { recursive: true })
  .filter(file => /\.(css|tsx)$/.test(file))
  .map(file => [file.split(path.sep).join('/'), fs.readFileSync(path.join(root, file), 'utf8')]);
const css = files.find(([name]) => name === 'shared/styles/base.css')[1];

test('interface usa os diálogos compartilhados e variáveis definidas', () => {
  const definitions = new Set(files.flatMap(([, text]) =>
    Array.from(text.matchAll(/(--[\w-]+)['"]?\s*:/g), m => m[1])));
  for (const [name, text] of files) {
    if (name.endsWith('.tsx') && name !== 'shared/ui/ui.tsx') {
      assert.doesNotMatch(text, /<dialog\b|\srole=["'](?:alert)?dialog["']/, name);
    }
    for (const [, token] of text.matchAll(/var\((--[\w-]+)\)/g)) {
      assert.ok(definitions.has(token), name + ' usa ' + token + ' sem definição');
    }
  }
});

test('novas telas e controles não introduzem cores hexadecimais avulsas', () => {
  // Limites legados da auditoria, incluindo paletas de gráficos, código e xterm.
  // Toda nova folha começa em zero. Reduzir os limites ao migrar estilos antigos.
  const legacy = {
    'features/code-viewer/code-viewer.css': 3, 'features/contexts/contexts.css': 3,
    'features/mcp/mcp-manager.css': 5, 'features/orchestrator/agent-canvas.css': 3,
    'features/orchestrator/agents.css': 6, 'features/orchestrator/orchestrator.css': 14,
    'features/plan-review/plan-review.css': 21, 'features/projects/projects.css': 1,
    'features/telemetry/telemetry.css': 4, 'features/telemetry/telemetry.tsx': 16,
    'features/terminal/TerminalView.tsx': 4, 'features/workflows/workflows.css': 6,
    'features/workflows/workflows.tsx': 10, 'features/worktrees/worktrees.css': 1,
    'shared/styles/motion.css': 21,
  };
  for (const [name, text] of files) {
    if (name === 'shared/styles/base.css') continue;
    const literals = text.match(/#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})\b/gi) ?? [];
    assert.ok(literals.length <= (legacy[name] ?? 0), name + ' · ' + literals.length + ' cores. Use tokens semânticos.');
  }
});

test('contraste de leitura e ação nos painéis principais', () => {
  const colors = new Map(Array.from(css.matchAll(/--([\w-]+):\s*#([\da-f]{6});/gi), m => [m[1], m[2]]));
  function luminance(name) {
    const rgb = colors.get(name).match(/../g).map(hex => parseInt(hex, 16) / 255)
      .map(c => c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4);
    return rgb[0] * .2126 + rgb[1] * .7152 + rgb[2] * .0722;
  }
  for (const [light, dark] of [['text-primary', 'bg-app'], ['text-secondary', 'bg-input'],
    ['text-muted', 'bg-panel'], ['text-dim', 'bg-panel'], ['accent', 'accent-ink'], ['danger-text', 'danger-bg']]) {
    assert.ok((luminance(light) + .05) / (luminance(dark) + .05) >= 4.5, light + ' / ' + dark);
  }
});

test('HandoffEditor não compartilha key de irmão com OrchestratorComposer ou ContextFollowup no terminal-panel', () => {
  const appSource = files.find(([name]) => name === 'app/App.tsx')[1];
  const handoffKey = appSource.match(/<HandoffEditor\b[^>]*\bkey=\{([^}]+)\}/)?.[1]?.trim();
  const composerKey = appSource.match(/<OrchestratorComposer\b[^>]*\bkey=\{([^}]+)\}/)?.[1]?.trim();
  const followupKey = appSource.match(/<ContextFollowup\b[^>]*\bkey=\{([^}]+)\}/)?.[1]?.trim();
  assert.ok(handoffKey, 'HandoffEditor deve definir key explícita');
  assert.notEqual(handoffKey, composerKey, 'HandoffEditor e OrchestratorComposer não podem compartilhar key no mesmo pai');
  assert.notEqual(handoffKey, followupKey, 'HandoffEditor e ContextFollowup não podem compartilhar key no mesmo pai');
});

test('ProviderIcon suporta modo pseudo-elemento para não poluir texto de opções nativas', () => {
  const providersSource = files.find(([name]) => name === 'shared/ui/providers.tsx')[1];
  const uiCss = files.find(([name]) => name === 'shared/ui/ui.css')[1];
  const orchestratorSource = files.find(([name]) => name === 'features/orchestrator/orchestrator.tsx')[1];
  assert.match(providersSource, /glyphMode\s*=\s*'text'/);
  assert.match(providersSource, /data-glyph-mode=/);
  assert.match(providersSource, /<ProviderIcon id=\{id\} glyphMode="pseudo"\/>\{displayName\}/);
  assert.match(uiCss, /\.ui-provider-icon\[data-glyph-mode="pseudo"\]::before\s*\{\s*content:\s*attr\(data-glyph\)/);
  assert.match(orchestratorSource, /<ProviderIcon\s+id=\{provider\}\s+glyphMode="pseudo"/);
});
