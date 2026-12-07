const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

function specificity(selector) {
  const cleaned = selector.replace(/:not\([^)]*\)/g, '');
  const ids = (cleaned.match(/#[a-zA-Z0-9_-]+/g) || []).length;
  const classes = (cleaned.match(/\.[a-zA-Z0-9_-]+|\[[^\]]+\]|:(?!:)[a-zA-Z0-9_-]+/g) || []).length;
  const elements = (cleaned.replace(/#[a-zA-Z0-9_-]+|\.[a-zA-Z0-9_-]+|\[[^\]]+\]|::?[a-zA-Z0-9_-]+(\([^)]*\))?/g, '')
    .match(/\b[a-zA-Z][a-zA-Z0-9-]*\b/g) || []).length;
  return [ids, classes, elements];
}

function compareSpecificity(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

test('botão de fechar aba de sessão mantém especificidade maior que .tabs button e preserva tamanho do ícone SVG', () => {
  const css = fs.readFileSync(path.join(__dirname, '../../src/features/terminal/terminal-layout.css'), 'utf8');
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]+)\}/g)].map(match => ({
    selector: match[1].trim(),
    body: match[2].trim(),
  }));

  const tabButtonRule = rules.find(r => r.selector === '.terminal-session-navigation .tabs button');
  assert.ok(tabButtonRule, 'regra base .terminal-session-navigation .tabs button não encontrada');

  const closeButtonRule = rules.find(r => r.selector.includes('.terminal-tab-close') && !r.selector.includes('svg') && !r.selector.includes(':hover'));
  assert.ok(closeButtonRule, 'regra do botão .terminal-tab-close não encontrada');
  assert.match(closeButtonRule.body, /\bpadding\s*:\s*0\b/, 'botão de fechar precisa zerar o padding para não esmagar o ícone X');
  assert.ok(
    compareSpecificity(specificity(closeButtonRule.selector), specificity(tabButtonRule.selector)) > 0,
    `especificidade de "${closeButtonRule.selector}" deve superar "${tabButtonRule.selector}"`,
  );

  const closeSvgRule = rules.find(r => r.selector.includes('.terminal-tab-close svg'));
  assert.ok(closeSvgRule, 'regra .terminal-tab-close svg não encontrada');
  assert.match(closeSvgRule.body, /\bflex\s*:\s*none\b/, 'ícone SVG do botão de fechar não deve encolher');
  assert.match(closeSvgRule.body, /\bwidth\s*:\s*13px\b/, 'ícone SVG do botão de fechar deve ter largura explícita');
  assert.match(closeSvgRule.body, /\bheight\s*:\s*13px\b/, 'ícone SVG do botão de fechar deve ter altura explícita');
});
