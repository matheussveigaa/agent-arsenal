const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { AntigravityDriver, ClaudeCodeDriver, CodexDriver, antigravityQuotaArgs, claudeQuotaArgs } = require('../../electron/providers/registry.cjs');
const { startOrchestrator } = require('../../electron/services/orchestrator-transport.cjs');
const { startWorker } = require('../../electron/services/worker-transport.cjs');
const { conversationTokenTotals, tokenSnapshot, antigravityLimits, claudeLimits, claudeUsageLimits, codexLimits, createLimitRefresher, mergeLimits, trackWorkerUsage } = require('../../electron/providers/usage.cjs');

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

test('claudeUsageLimits interpreta resposta de get_usage (janelas, precisão, model_scoped e extra_usage)', () => {
  assert.deepEqual(claudeUsageLimits(null), []);
  assert.deepEqual(claudeUsageLimits({ rate_limits_available: false, rate_limits: null }), []);

  const limits = claudeUsageLimits({
    rate_limits_available: true,
    rate_limits: {
      five_hour: { utilization: 15, utilization_precise: 15.4, resets_at: '2033-05-18T03:33:20.000Z' },
      seven_day: { utilization: 100, utilization_precise: 99.8, resets_at: '2033-05-25T03:33:20.000Z' },
      seven_day_opus: null,
      seven_day_sonnet: { utilization: 5, resets_at: '2033-05-25T03:33:20.000Z' },
      seven_day_oauth_apps: { utilization: 2, resets_at: null },
      model_scoped: [
        { display_name: 'Fable', utilization: 12, utilization_precise: 12.5, resets_at: '2033-05-25T03:33:20.000Z' },
        { display_name: 'Sonnet', utilization: 99, resets_at: '2033-05-25T03:33:20.000Z' },
        { display_name: 'Haiku', utilization: 10, resets_at: '2033-05-25T03:33:20.000Z' },
      ],
      extra_usage: { is_enabled: true, monthly_limit: 5000, used_credits: 1250, utilization: 25 },
    },
  });

  assert.deepEqual(limits, [
    { id: 'five_hour', remaining: 84.6, resetsAt: 2000000000 },
    { id: 'seven_day', remaining: 0, resetsAt: 2000604800 },
    { id: 'seven_day_sonnet', remaining: 95, resetsAt: 2000604800 },
    { id: 'seven_day_oauth_apps', remaining: 98, resetsAt: undefined },
    { id: 'seven_day_fable', remaining: 87.5, resetsAt: 2000604800 },
    { id: 'claude:model:haiku', name: 'Haiku', minutes: 10080, remaining: 90, resetsAt: 2000604800 },
    { id: 'overage', remaining: 75, resetsAt: undefined },
  ]);

  // extra_usage desabilitado não deve aparecer
  const withoutExtra = claudeUsageLimits({
    rate_limits: {
      five_hour: { utilization: 20, resets_at: '2033-05-18T03:33:20.000Z' },
      extra_usage: { is_enabled: false, utilization: 50 },
    },
  });
  assert.deepEqual(withoutExtra, [{ id: 'five_hour', remaining: 80, resetsAt: 2000000000 }]);
});

test('antigravityLimits usa nome do grupo quando disponível e ignora reset epoch 0', () => {
  const limits = antigravityLimits({
    command: {
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.8968, reset_time: '2026-12-07T00:41:11Z' },
              { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.9642, reset_time: '2026-12-13T19:41:11Z' },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
            ],
          },
        ],
      },
    },
  });
  assert.deepEqual(limits.map(({ id, name, minutes, resetsAt }) => ({ id, name, minutes, hasReset: resetsAt !== undefined })), [
    { id: 'agy:0:gemini-5h', name: 'Gemini Models', minutes: 300, hasReset: true },
    { id: 'agy:0:gemini-weekly', name: 'Gemini Models', minutes: 10080, hasReset: true },
    { id: 'agy:1:3p-5h', name: 'Claude and GPT models', minutes: 300, hasReset: false },
  ]);
});

test('Antigravity contabiliza tokens incrementalmente no modo stream-json (step_update)', { timeout: 10000 }, async t => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-usage-agy-steps-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const driver = new AntigravityDriver();
  const fixture = path.join(__dirname, '..', 'fixtures', 'antigravity-cli.cjs');
  const worker = startWorker(process.execPath, [fixture, ...driver.getPromptArgs('handoff-steps')], cwd, driver);
  t.after(() => worker.kill());
  const seen = [];
  worker.onUsage(({ current }) => seen.push(current));
  const exit = await new Promise(resolve => worker.onExit(resolve));
  assert.equal(exit.exitCode, 0);
  assert.deepEqual(seen, [24, 61]);
});

test('atualizador de limites atualiza Antigravity durante e logo após o turno sem bloquear por 55s', () => {
  let clock = 100_000;
  let driver = 'antigravity';
  let running = true;
  let limits;
  const invocation = { command: 'agy', prefix: [] };
  const probes = [];
  const refresher = createLimitRefresher({
    getDriver: () => driver,
    getInvocation: () => invocation,
    getLimits: () => limits,
    isBlocked: () => false,
    isRunning: () => running,
    now: () => clock,
    onLimits(windows, replace) { limits = mergeLimits(limits, windows, replace, clock); },
    startProbe() {
      let onLimitsCb, onExitCb;
      const probe = {
        killed: false,
        onLimits: cb => { onLimitsCb = cb; },
        onExit: cb => { onExitCb = cb; },
        emitLimits: (windows, replace) => onLimitsCb?.(windows, replace),
        finish: () => onExitCb?.(),
        kill() { this.killed = true; onExitCb?.(); },
      };
      probes.push(probe);
      return probe;
    },
  });

  // Antigravity permite consultar limites mesmo durante um turno ativo.
  assert.equal(refresher.refresh(), true);
  assert.equal(probes.length, 1);
  probes[0].emitLimits([{ id: 'agy:0:gemini-5h', remaining: 90 }], true);
  probes[0].finish();
  assert.equal(limits[0].remaining, 90);

  // Sem force, respeita o cooldown de 55s após leitura bem-sucedida.
  clock += 10_000;
  assert.equal(refresher.refresh(), false);

  // Ao terminar o turno (force = true), atualiza imediatamente sem aguardar 55s.
  running = false;
  assert.equal(refresher.refresh(true), true);
  assert.equal(probes.length, 2);
  probes[1].emitLimits([{ id: 'agy:0:gemini-5h', remaining: 82 }], true);
  probes[1].finish();
  assert.equal(limits[0].remaining, 82);

  // Se um probe falhar sem retornar limites, permite nova tentativa após 10s (não 55s).
  clock += 60_000;
  assert.equal(refresher.refresh(), true);
  probes[2].finish();
  clock += 5_000;
  assert.equal(refresher.refresh(), false);
  clock += 6_000;
  assert.equal(refresher.refresh(), true);
  probes[3].finish();

  // Claude Code também permite consultar limites durante e logo após um turno ativo (probe get_usage isolado).
  driver = 'claude';
  running = true;
  clock += 60_000;
  assert.equal(refresher.refresh(), true);
  assert.equal(probes.length, 5);
  probes[4].emitLimits([{ id: 'five_hour', remaining: 63 }], true);
  probes[4].finish();
  assert.equal(limits[0].remaining, 63);
  running = false;
  clock += 5_000;
  assert.equal(refresher.refresh(true), true);
  assert.equal(probes.length, 6);
  probes[5].emitLimits([{ id: 'five_hour', remaining: 60 }, { id: 'seven_day', remaining: 80 }], true);
  probes[5].finish();
  assert.equal(limits.length, 2);

  // Codex não dispara probe paralelo enquanto um turno está ativo (usa o app-server do próprio turno).
  driver = 'codex';
  running = true;
  clock += 60_000;
  assert.equal(refresher.refresh(), false);
  running = false;
  assert.equal(refresher.refresh(), true);
  probes[6].finish();
});

for (const driver of [new ClaudeCodeDriver(), new CodexDriver(), new AntigravityDriver()]) {
  test(`cotas e contagem incremental em dois turnos reais do transporte (${driver.id})`, { timeout: 10000 }, async t => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-usage-'));
    const fixture = driver.id === 'antigravity' ? 'fixtures/antigravity-cli.cjs' : 'fixtures/provider-cli.cjs';
    const provider = path.join(cwd, driver.id);
    await fs.copyFile(path.join(__dirname, '..', fixture), provider);
    const terminal = startOrchestrator({ command: process.execPath, prefix: [provider], cwd, driver,
      configuration: {}, newIdentity: '87654321-1234-1234-1234-123456789abc' });
    t.after(async () => {
      terminal.kill();
      await fs.rm(cwd, { recursive: true, force: true });
    });
    const usage = [];
    let lastUsage;
    let limits;
    terminal.onUsage(value => {
      if (!lastUsage || value.current !== lastUsage.current || value.total !== lastUsage.total) usage.push([value.current, value.total]);
      lastUsage = value;
    });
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
    assert.deepEqual(tokenSnapshot(lastUsage).totals, driver.id === "codex" ? { input: 61, output: 61 } : { input: 48, output: 74 });
    assert.equal(lastUsage.totalsPartial, undefined);
    if (driver.id === 'antigravity') {
      const adapter = {
        start() {},
        receive(reply, io) {
          if (reply.status === 'SUCCESS') { io.limits(antigravityLimits(reply), true); io.finish(0); }
          else io.finish(1);
          return true;
        },
      };
      const probe = startWorker(process.execPath, [provider, ...antigravityQuotaArgs], cwd, driver, adapter);
      probe.onLimits((windows, replace) => { limits = mergeLimits(limits, windows, replace); });
      await new Promise(resolve => probe.onExit(resolve));
      assert.equal(Math.round(limits.find(limit => limit.id === 'agy:0:gemini-5h').remaining), 63);
      assert.equal(limits.find(limit => limit.id === 'agy:0:gemini-weekly').remaining, 80);
    } else if (driver.id === 'claude') {
      assert.equal(Math.round(limits.find(limit => limit.id === 'five_hour').remaining), 63);
      const adapter = {
        start: io => io.send({ type: 'control_request', request_id: 'usage', request: { subtype: 'get_usage', skip_behaviors: true } }),
        receive(reply, io) {
          if (reply.type === 'control_response' && reply.response?.request_id === 'usage') {
            if (reply.response.subtype === 'success') {
              const windows = claudeUsageLimits(reply.response.response);
              if (windows.length) io.limits(windows, true);
              io.finish(0);
            } else io.finish(1);
          }
          return true;
        },
      };
      const probe = startWorker(process.execPath, [provider, ...claudeQuotaArgs], cwd, driver, adapter);
      probe.onLimits((windows, replace) => { limits = mergeLimits(limits, windows, replace); });
      await new Promise(resolve => probe.onExit(resolve));
      assert.equal(Math.round(limits.find(limit => limit.id === 'five_hour').remaining), 63);
      assert.equal(limits.find(limit => limit.id === 'seven_day').remaining, 80);
    } else {
      assert.equal(Math.round(limits.find(limit => limit.id === 'codex:primary').remaining), 63);
      assert.equal(limits.find(limit => limit.id === 'codex:secondary').remaining, 80);
    }
  });
}

test('totais da conversa preservam histórico parcial, zeros e dados após restaurar', () => {
  const prior = { total: 100 };
  const partial = conversationTokenTotals(prior, 12, { input: 12 });
  assert.deepEqual(partial, { totals: { input: 12 }, totalsPartial: true });
  const restored = tokenSnapshot({ total: 112, ...partial });
  assert.deepEqual(conversationTokenTotals(restored, 1, { input: 0, output: 1 }),
    { totals: { input: 12, output: 1 }, totalsPartial: true });
  assert.deepEqual(conversationTokenTotals({ total: 0 }, 0, { input: 0, output: 0 }),
    { totals: { input: 0, output: 0 }, totalsPartial: undefined });
});
