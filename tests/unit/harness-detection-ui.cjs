const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..', '..');
const read = (...parts) => fs.readFileSync(path.join(root, ...parts), 'utf8');
const hook = read('src', 'features', 'orchestrator', 'harness-detection.ts');
const app = read('src', 'app', 'App.tsx');
const css = read('src', 'shared', 'styles', 'base.css');

test('detecção de provedores: backoff crescente e re-detecção automática sem ação manual', () => {
  const delays = hook.match(/HARNESS_RETRY_DELAYS_MS = \[([^\]]+)\]/)[1].split(',').map(Number);
  assert.ok(delays.length >= 4 && delays[0] <= 2000, 'primeira rechecagem deve ser rápida');
  assert.deepEqual([...delays].sort((a, b) => a - b), delays, 'atrasos devem crescer');
  assert.match(hook, /window\.arsenal\.redetectHarnesses\(\)/);
  assert.match(hook, /addEventListener\('focus'/, 'rechecagem ao focar a janela');
  assert.match(hook, /HARNESS_VERIFYING_ATTEMPTS/);
});

test('detecção de provedores: UI mostra "Verificando…" e oferece rechecagem manual para os três provedores', () => {
  assert.match(app, /useHarnessDetection\(snapshot\.harnesses/);
  assert.match(app, /harnessDetection\.verifying \? 'Verificando…' : 'Não encontrado'/);
  assert.match(app, /Rechecar provedores/);
  assert.match(css, /\.harness small i\.checking/);
  assert.match(css, /prefers-reduced-motion[^}]*\{[^}]*\.harness small i\.checking/);
});

test('detecção de provedores: IPC de redetecção exposto no main, preload e tipos', () => {
  assert.match(read('electron', 'main.cjs'), /ipcMain\.handle\('harness:redetect'/);
  assert.match(read('electron', 'preload.cjs'), /redetectHarnesses:.*'harness:redetect'/);
  assert.match(read('shared', 'ipc.ts'), /redetectHarnesses\(\): Promise<Harness\[\]>/);
});
