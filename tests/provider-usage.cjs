const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { ClaudeCodeDriver, CodexDriver } = require('../electron/drivers.cjs');
const { startOrchestrator } = require('../electron/orchestrator-transport.cjs');
const { claudeLimits, codexLimits, mergeLimits, trackWorkerUsage } = require('../electron/provider-usage.cjs');

test('limites por janela, atualizações parciais e retirada de limites antigos', () => {
  const claude = claudeLimits({ rateLimitType: 'five_hour', status: 'rejected', resetsAt: 2000000000 });
  assert.deepEqual(claude, [{ id: 'five_hour', remaining: 0, resetsAt: 2000000000 }]);
  assert.deepEqual(claudeLimits({ rateLimitType: 'seven_day', status: 'allowed' }), []);
  const codex = codexLimits({ rateLimitsByLimitId: { codex: { limitId: 'codex',
    primary: { windowDurationMins: 300, usedPercent: 22 }, secondary: { windowDurationMins: 10080, usedPercent: 3 },
    individualLimit: { limit: '500', remainingPercent: 70 },
  } } });
  assert.deepEqual(codex.map(limit => limit.remaining), [78, 97, 70]);
  const initial = mergeLimits([], codex, true, 1000);
  const partial = mergeLimits(initial, [{ ...codex[0], remaining: 68 }], false, 2000);
  assert.deepEqual(partial.map(limit => [limit.remaining, limit.updatedAt]), [[68, 2000], [97, 1000], [70, 1000]]);
  assert.deepEqual(mergeLimits(partial, [], true), []);
});

test('replay do Codex estabelece a base sem publicar uso de outro turno', () => {
  const values = [];
  const usage = trackWorkerUsage('codex', { resumed: true }, value => values.push(value));
  usage.codex(300, true);
  usage.codex(360, false, 20);
  usage.codex(360, false, 20);
  assert.deepEqual(values, [{ current: 60, nativeTotal: 360 }]);
});

for (const driver of [new ClaudeCodeDriver(), new CodexDriver()]) {
  test(`cotas e contagem incremental em dois turnos reais do transporte (${driver.id})`, { timeout: 10000 }, async t => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-usage-'));
    const provider = path.join(cwd, driver.id);
    await fs.copyFile(path.join(__dirname, 'fixtures/provider-cli.cjs'), provider);
    const terminal = startOrchestrator({ command: process.execPath, prefix: [provider], cwd, driver,
      configuration: {}, newIdentity: '87654321-1234-1234-1234-123456789abc' });
    t.after(async () => {
      terminal.kill();
      await fs.rm(cwd, { recursive: true, force: true });
    });
    const usage = [];
    let limits;
    terminal.onUsage(value => usage.push([value.current, value.total]));
    terminal.onLimits((windows, replace) => { limits = mergeLimits(limits, windows, replace); });
    for (const prompt of ['usage-first', 'usage-second']) {
      const completed = new Promise(resolve => {
        const listener = terminal.onState(() => {
          if (terminal.state().running) return;
          listener.dispose();
          resolve();
        });
      });
      assert.equal(terminal.push({ prompt, message: prompt }), true);
      await completed;
    }
    assert.deepEqual(usage, [[undefined, undefined], [24, 24], [61, 61], [undefined, 61], [24, 85], [61, 122]]);
    assert.equal(Math.round(limits.find(limit => limit.id === (driver.id === 'codex' ? 'codex:primary' : 'five_hour')).remaining), 63);
    if (driver.id === 'codex') assert.equal(limits.find(limit => limit.id === 'codex:secondary').remaining, 80);
  });
}
