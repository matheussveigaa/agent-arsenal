const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..', '..');
const baseCss = fs.readFileSync(path.join(root, 'src', 'shared', 'styles', 'base.css'), 'utf8');
const agentsCss = fs.readFileSync(path.join(root, 'src', 'features', 'orchestrator', 'agents.css'), 'utf8');
const agentsTsx = fs.readFileSync(path.join(root, 'src', 'features', 'orchestrator', 'agents.tsx'), 'utf8');
const contextsCss = fs.readFileSync(path.join(root, 'src', 'features', 'contexts', 'contexts.css'), 'utf8');
const appTsx = fs.readFileSync(path.join(root, 'src', 'app', 'App.tsx'), 'utf8');
const terminalLayoutTsx = fs.readFileSync(path.join(root, 'src', 'features', 'terminal', 'terminal-layout.tsx'), 'utf8');

test('Central de agentes: grid de provedores responsivo e paridade visual para Claude, Codex e Antigravity', () => {
  assert.match(baseCss, /\.harnesses\s*\{[^}]*repeat\(auto-fit,\s*minmax\(/);
  for (const provider of ['claude', 'codex', 'antigravity']) {
    assert.match(agentsCss, new RegExp(`\\.session-provider-icon\\.${provider}\\b`), `agents.css deve estilizar ${provider}`);
  }
  assert.match(baseCss, /\.harness-logo\.codex\b/);
  assert.match(baseCss, /\.harness-logo\.antigravity\b/);
});

test('Central de agentes: badges semanticos e acao de exclusao discreta na AgentTree', () => {
  for (const tone of ['running', 'handoff', 'done', 'error', 'history']) {
    assert.match(agentsCss, new RegExp(`\\.agent-status\\.tone-${tone}\\b`), `agents.css deve definir tone-${tone}`);
  }
  assert.match(agentsTsx, /export function sessionStatusTone\(/);
  assert.match(agentsTsx, /agent-tree-filters/);
  assert.match(agentsTsx, /agent-tree-empty/);
  assert.match(agentsCss, /\.session-delete:not\(:disabled\):is\(:hover,\s*:focus-visible\)/);
});

test('Central de agentes: KPIs, disclosures colapsaveis, dica de CTA bloqueado e cards de memoria', () => {
  assert.match(appTsx, /className="workspace-summary"/);
  assert.match(appTsx, /session-skills-disclosure/);
  assert.match(appTsx, /launch-blocked-hint/);
  assert.match(baseCss, /\.orchestrator-mode-box\b/);
  assert.match(contextsCss, /\.memory-note-head\b/);
  assert.match(contextsCss, /\.run-status-pill\.running\b/);
});

test('Central de agentes: abrir nova sessao expande terminal recolhido e troca para a nova sessao', () => {
  assert.match(terminalLayoutTsx, /collapsed\?:\s*boolean/);
  assert.match(terminalLayoutTsx, /onCollapsedChange\?\(collapsed:\s*boolean\):\s*void/);
  assert.match(appTsx, /const \[terminalCollapsed, setTerminalCollapsed\] = useState\(false\)/);
  assert.match(appTsx, /<TerminalLayout collapsed=\{terminalCollapsed\} onCollapsedChange=\{setTerminalCollapsed\}/);
  const launchBlock = appTsx.match(/async function launch\(\)\s*\{[\s\S]*?\n  \}/);
  assert(launchBlock, 'App.tsx deve definir launch()');
  assert.match(launchBlock[0], /setActive\(session\.id\)/);
  assert.match(launchBlock[0], /setTerminalCollapsed\(false\)/);
  assert.match(launchBlock[0], /setSessions\(previous => \[\.\.\.previous\.filter\(item => item\.id !== session\.id\), session\]\)/);
});
