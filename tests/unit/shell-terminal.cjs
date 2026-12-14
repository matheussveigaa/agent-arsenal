const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const ts = require('typescript');
const { createShellTerminalService } = require('../../electron/services/shell-terminal.cjs');

function loadTs(relPath, imports = {}) {
  const file = path.join(__dirname, '../..', relPath);
  const source = fs.readFileSync(file, 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  });
  const mod = { exports: {} };
  const loadImport = id => imports[id] ?? (id.startsWith('.') ? {} : require(id));
  new Function('module', 'exports', 'require', outputText)(mod, mod.exports, loadImport);
  return mod.exports;
}

const { isShellToggleShortcut } = loadTs('src/features/terminal/shell-shortcuts.ts');
const areasModel = loadTs('src/features/orchestrator/canvas-area-model.ts');
const canvasModel = loadTs('src/features/orchestrator/agent-canvas-model.ts', {
  './canvas-area-model': areasModel,
  './agents': {
    sessionStatus: () => 'Em execução',
    sessionStatusTone: () => 'running',
  },
});

async function waitUntil(fn, timeoutMs = 6000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fn()) return;
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  throw new Error('Timed out waiting for condition');
}

test('shell-terminal service manages real PTY lifecycle, buffer and limits', async () => {
  const events = [];
  let service;
  let serviceWithCapture;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arsenal-shell-unit-'));
  try {
    service = createShellTerminalService({ emit: event => events.push(event) });
    const profiles = service.listProfiles();
    assert.ok(profiles.length >= 1);
    assert.equal(profiles.filter(p => p.default).length, 1);

    // Invalid cwd falls back to valid project directory
    const shell = service.create({
      project: tempDir,
      cwd: path.join(tempDir, 'non-existent-subdir'),
      cols: 80,
      rows: 24,
    });
    assert.equal(shell.cwd, path.resolve(tempDir));
    assert.ok(events.some(e => e.type === 'shell-created' && e.shell.id === shell.id));

    let output = '';
    let shell2;
    serviceWithCapture = createShellTerminalService({
      emit: event => {
        events.push(event);
        if (event.type === 'shell-output' && shell2 && event.id === shell2.id) {
          output += event.data;
          serviceWithCapture.written(shell2.id);
        }
      },
    });
    shell2 = serviceWithCapture.create({ project: tempDir, cwd: tempDir, title: 'Shell Teste' });
    serviceWithCapture.attach(shell2.id);

    const marker = 'ARSENAL_SHELL_OK_' + Date.now();
    assert.equal(serviceWithCapture.write(shell2.id, `echo ${marker}\r`), true);
    await waitUntil(() => output.includes(marker));

    // Detach and re-attach replays buffered output
    output = '';
    serviceWithCapture.detach(shell2.id);
    serviceWithCapture.attach(shell2.id);
    await waitUntil(() => output.includes(marker));

    // Reject payload > 65536
    assert.equal(serviceWithCapture.write(shell2.id, 'x'.repeat(65537)), false);

    // Resize clamps safely
    assert.equal(serviceWithCapture.resize(shell2.id, 1, 1), true);
    assert.equal(serviceWithCapture.resize(shell2.id, 5000, 5000), true);

    // Rename
    const renamed = serviceWithCapture.rename(shell2.id, 'Build Shell');
    assert.equal(renamed.title, 'Build Shell');
    assert.ok(events.some(e => e.type === 'shell-updated' && e.shell.title === 'Build Shell'));

    await serviceWithCapture.kill(shell2.id);
    assert.ok(events.some(e => e.type === 'shell-closed' && e.id === shell2.id));
    assert.equal(serviceWithCapture.list().length, 0);

    await service.killAll();
    assert.equal(service.list().length, 0);
  } finally {
    await serviceWithCapture?.killAll().catch(() => {});
    await service?.killAll().catch(() => {});
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('isShellToggleShortcut handles Backquote, modals and .xterm hosts', () => {
  const makeEvent = (overrides = {}, closestMatch = () => null) => ({
    ctrlKey: true,
    altKey: false,
    metaKey: false,
    shiftKey: false,
    repeat: false,
    isComposing: false,
    defaultPrevented: false,
    code: 'Backquote',
    target: { closest: closestMatch },
    ...overrides,
  });

  assert.equal(isShellToggleShortcut(makeEvent()), true);
  assert.equal(isShellToggleShortcut(makeEvent({ shiftKey: true })), false);
  assert.equal(isShellToggleShortcut(makeEvent({ code: 'KeyA' })), false);
  assert.equal(isShellToggleShortcut(makeEvent({}, sel => sel.includes('dialog') ? {} : null)), false);
  assert.equal(isShellToggleShortcut(makeEvent({}, sel => sel === '.shell-terminal-host .xterm' ? {} : null)), true);
  assert.equal(isShellToggleShortcut(makeEvent({}, sel => sel.includes('.xterm') && !sel.includes('shell-terminal-host') ? {} : null)), false);
  assert.equal(isShellToggleShortcut(makeEvent({}, sel => sel.includes('input') ? {} : null)), false);
});

test('agent-canvas-model and canvas-area-model support shell:* nodes', () => {
  const nodeId = canvasModel.shellCanvasId('abc-123');
  assert.equal(nodeId, 'shell:abc-123');
  assert.equal(canvasModel.isShellCanvasId(nodeId), true);
  assert.equal(canvasModel.isShellCanvasId('session-1'), false);

  let layout = { camera: { x: 0, y: 0, zoom: 1 }, nodes: {} };
  layout = canvasModel.prepareCanvasNodes(layout, [], [], [nodeId]);
  assert.ok(layout.nodes[nodeId]);

  layout = areasModel.createCanvasArea(layout, 'area-1', [nodeId], { x: 0, y: 0 });
  assert.deepEqual(layout.areas[0].members, [nodeId]);

  const arranged = canvasModel.arrangeCanvas(layout, [], [], [nodeId]);
  assert.ok(arranged.nodes[nodeId]);
});
