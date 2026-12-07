const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const ts = require('typescript');

function loadWorkflowGraphLayout() {
  const filePath = path.join(__dirname, '../../src/features/workflows/workflow-graph-layout.ts');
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

function makeOutlets(transitions) {
  return transitions.flatMap(({ target, parallel, waitForSubagents, loop }) => [
    {
      label: 'Turno concluído',
      target,
      afterParallel: Boolean(waitForSubagents && parallel?.length),
      isLoop: Boolean(loop),
      isParallel: false,
    },
    ...(loop && loop.onLimit && loop.onLimit !== ':finish'
      ? [{ label: 'Limite do loop', target: loop.onLimit, afterParallel: false, isLoop: false, isParallel: false }]
      : []),
    ...(parallel ?? []).map(parallelTarget => ({
      label: 'Em paralelo',
      target: parallelTarget,
      afterParallel: false,
      isLoop: false,
      isParallel: true,
    })),
  ]);
}

test('CSS do canvas de workflow impede overflow horizontal dos cards e colisão entre colunas', () => {
  const css = fs.readFileSync(path.join(__dirname, '../../src/features/workflows/workflows.css'), 'utf8');
  const rules = new Map(
    [...css.matchAll(/([^{}]+)\{([^{}]+)\}/g)].map(match => [match[1].trim(), match[2].trim()]),
  );

  const columnRule = rules.get('.workflow-column');
  assert.ok(columnRule, 'regra .workflow-column não encontrada');
  assert.match(columnRule, /grid-template-columns\s*:\s*minmax\(0,\s*1fr\)/);
  assert.match(columnRule, /flex\s*:\s*0\s+0\s+\d+px/);
  assert.match(columnRule, /min-width\s*:\s*0/);

  const nodeRule = rules.get('.workflow-node');
  assert.ok(nodeRule, 'regra .workflow-node não encontrada');
  assert.match(nodeRule, /width\s*:\s*100%/);
  assert.match(nodeRule, /min-width\s*:\s*0/);
  assert.match(nodeRule, /max-width\s*:\s*100%/);

  const selectRule = rules.get('.workflow-node-select');
  assert.ok(selectRule, 'regra .workflow-node-select não encontrada');
  assert.match(selectRule, /grid-template-columns\s*:\s*minmax\(0,\s*1fr\)/);
  assert.match(selectRule, /min-width\s*:\s*0/);

  const eventRule = rules.get('.workflow-outlet-event');
  const targetRule = rules.get('.workflow-outlet-target');
  assert.ok(eventRule, 'regra .workflow-outlet-event não encontrada');
  assert.ok(targetRule, 'regra .workflow-outlet-target não encontrada');
  assert.match(eventRule, /max-width\s*:/);
  assert.match(targetRule, /flex\s*:\s*1\s+1\s+0%/);
});

test('computeWorkflowLayout alinha subagentes em paralelo na ordem das saídas e posiciona pós-paralelo na coluna seguinte', () => {
  const { computeWorkflowLayout } = loadWorkflowGraphLayout();
  const steps = [
    {
      id: 'impl',
      transitions: [{ target: 'double-check', parallel: ['qc-req', 'qc-qual'], waitForSubagents: true }],
    },
    // Ordem invertida no array para validar ordenação por baricentro das saídas
    { id: 'qc-qual', transitions: [] },
    { id: 'qc-req', transitions: [] },
    { id: 'double-check', transitions: [] },
    { id: 'orphan', transitions: [] },
  ];

  const layout = computeWorkflowLayout(steps, 'impl', step => makeOutlets(step.transitions));
  assert.equal(layout.columns.length, 3);
  assert.deepEqual(layout.columns[0].map(s => s.id), ['impl']);
  assert.deepEqual(layout.columns[1].map(s => s.id), ['qc-req', 'qc-qual']);
  assert.deepEqual(layout.columns[2].map(s => s.id), ['double-check']);
  assert.deepEqual(layout.disconnected.map(s => s.id), ['orphan']);
  assert.equal(layout.backEdgeCount, 0);
  assert.equal(layout.skipEdgeCount, 1);
});

test('computeWorkflowEdges desvia arestas que pulam colunas com subagentes sem atravessar cards e preserva loops no topo', () => {
  const { computeWorkflowEdges, computeSurfacePadding } = loadWorkflowGraphLayout();
  const padding = computeSurfacePadding(1, 1);
  assert.ok(padding.top >= 64, 'padding superior deve acomodar arestas de loop e desvio');
  assert.ok(padding.bottom >= 44, 'padding inferior deve acomodar desvio');

  const columnBounds = new Map([
    [0, { top: 100, bottom: 260 }],
    [1, { top: 64, bottom: 320 }],
    [2, { top: 120, bottom: 240 }],
  ]);

  const edges = computeWorkflowEdges([
    // Aresta pulando Col 0 -> Col 2 atravessaria Col 1 (y=190 -> toY=160 dentro de [64, 320])
    {
      key: 'impl:0:double-check',
      sourceId: 'impl',
      targetId: 'double-check',
      sourceCol: 0,
      targetCol: 2,
      startRect: { left: 34, right: 290, top: 180, bottom: 200, width: 256, height: 20 },
      endRect: { left: 666, right: 922, top: 120, bottom: 200, width: 256, height: 80 },
      active: true,
      isParallel: false,
    },
    // Aresta paralela Col 0 -> Col 1 (adjacente)
    {
      key: 'impl:1:qc-req',
      sourceId: 'impl',
      targetId: 'qc-req',
      sourceCol: 0,
      targetCol: 1,
      startRect: { left: 34, right: 290, top: 205, bottom: 225, width: 256, height: 20 },
      endRect: { left: 350, right: 606, top: 64, bottom: 144, width: 256, height: 80 },
      active: false,
      isParallel: true,
    },
    // Loop Col 2 -> Col 0 (back-edge)
    {
      key: 'double-check:0:impl',
      sourceId: 'double-check',
      targetId: 'impl',
      sourceCol: 2,
      targetCol: 0,
      startRect: { left: 666, right: 922, top: 210, bottom: 230, width: 256, height: 20 },
      endRect: { left: 34, right: 290, top: 100, bottom: 180, width: 256, height: 80 },
      active: false,
      isParallel: false,
    },
  ], columnBounds);

  const skipEdge = edges.find(e => e.key === 'impl:0:double-check');
  assert.ok(skipEdge);
  assert.equal(skipEdge.back, false);
  assert.match(skipEdge.d, /Q /, 'aresta que pula coluna obstruída deve contornar com curvas suaves');

  const parallelEdge = edges.find(e => e.key === 'impl:1:qc-req');
  assert.ok(parallelEdge);
  assert.equal(parallelEdge.back, false);
  assert.equal(parallelEdge.parallel, true);
  assert.match(parallelEdge.d, /^M 290 215 C /);

  const loopEdge = edges.find(e => e.key === 'double-check:0:impl');
  assert.ok(loopEdge);
  assert.equal(loopEdge.back, true);
  assert.match(loopEdge.d, /L 34 44 /, 'loop deve passar acima do topo da coluna mais alta (64 - 20 = 44)');
});
