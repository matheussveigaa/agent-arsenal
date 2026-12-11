const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const ts = require('typescript');

function load(name, imports) {
  const source = fs.readFileSync(path.join(__dirname, '../../src/features/orchestrator', name), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  });
  const module = { exports: {} };
  const loadImport = id => imports[id] ?? (id.startsWith('.') ? {} : require(id));
  new Function('module', 'exports', 'require', outputText)(module, module.exports, loadImport);
  return module.exports;
}

const agents = load('agents.tsx', {});
const { canvasGroups, canvasStatus } = load('agent-canvas-model.ts', { './agents': agents });

for (const driver of ['claude', 'codex', 'antigravity', 'future-provider']) {
  test(`Canvas de ${driver} preserva vínculos e filtra sessões encerradas`, () => {
    const root = { id: 'parent', driver, mode: 'interactive', archived: true };
    const live = { id: 'live', driver, mode: 'background-subagent', parentId: root.id, archived: true, live: true };
    const done = { id: 'done', driver, mode: 'background-subagent', parentId: root.id, exitCode: 0 };
    const orphan = { id: 'orphan', driver, mode: 'background-subagent', parentId: 'removed' };
    const groups = [
      { id: root.id, root, children: [live, done] },
      { id: 'removed', children: [orphan] },
      { id: 'closed', root: { ...root, id: 'closed' }, children: [] },
    ];

    assert.strictEqual(canvasGroups(groups, true), groups);
    const active = canvasGroups(groups, false);
    assert.deepEqual(active.map(group => group.id), ['parent', 'removed']);
    assert.strictEqual(active[0].root, root);
    assert.deepEqual(active.map(group => group.children), [[live], [orphan]]);
    assert.deepEqual(canvasGroups([{ ...groups[0], children: [{ ...live, exitCode: 0 }] }], false), []);
    assert.deepEqual(canvasGroups([{ ...groups[0], root: { ...root, archived: false }, children: [] }], false)[0].children, []);
  });

  test(`Canvas de ${driver} atualiza estado e repasse com os eventos comuns`, () => {
    const root = { driver, mode: 'interactive', integrated: true };
    const idle = { running: false, queued: 0, approvals: 0 };
    assert.equal(canvasStatus(root, idle).label, 'Disponível');
    assert.equal(canvasStatus(root, { ...idle, running: true }).label, 'Em execução');
    assert.equal(canvasStatus(root, { ...idle, questions: 1 }).label, 'Aguardando resposta');
    assert.equal(canvasStatus(root, { ...idle, approvals: 1 }).label, 'Aguardando aprovação');
    assert.equal(canvasStatus({ ...root, mode: 'background-subagent' }, idle).label, 'Em execução');
    assert.equal(canvasStatus({ ...root, exitCode: 0, delivery: 'pending' }, idle).label, 'Repasse disponível');
    assert.equal(canvasStatus({ ...root, exitCode: 1 }, idle).tone, 'error');
  });
}
