const assert = require('node:assert/strict');
const os = require('node:os');
const { test } = require('node:test');
const { startWorker } = require('../../electron/services/worker-transport.cjs');

const dummyDriver = {
  id: 'claude',
  workerEvent(event) {
    if (event?.type === 'result') {
      return { kind: 'assistant', output: event.result, report: event.result, final: true };
    }
    return null;
  },
};

test('startWorker emite exit mesmo quando processo neto segura stdout aberto após saída do pai', { timeout: 10000 }, async () => {
  const script = [
    'const { spawn } = require("node:child_process");',
    'const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 15000)"], { stdio: ["ignore", process.stdout, process.stderr], detached: true });',
    'child.unref();',
    'console.log(JSON.stringify({ type: "result", result: "Concluído antes do neto" }));',
    'process.exit(0);',
  ].join(' ');

  const startedAt = Date.now();
  const worker = startWorker(process.execPath, ['-e', script], os.tmpdir(), dummyDriver);
  const outcome = await new Promise(resolve => worker.onExit(resolve));
  const elapsed = Date.now() - startedAt;

  assert.equal(outcome.exitCode, 0);
  assert.equal(outcome.report, 'Concluído antes do neto');
  assert.ok(elapsed < 6000, `worker deveria encerrar pelo timer de drenagem sem travar (${elapsed}ms)`);
});

test('startWorker preserva código de saída específico não-zero do CLI quando adapter chama io.finish(1)', { timeout: 10000 }, async () => {
  const script = 'console.log(JSON.stringify({ type: "fail" })); process.exit(2);';
  const adapter = {
    start() {},
    receive(event, io) {
      if (event.type === 'fail') {
        io.finish(1);
        return true;
      }
      return false;
    },
  };
  const worker = startWorker(process.execPath, ['-e', script], os.tmpdir(), dummyDriver, adapter);
  const outcome = await new Promise(resolve => worker.onExit(resolve));
  assert.equal(outcome.exitCode, 2);
});
