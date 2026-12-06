const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { AntigravityDriver } = require('../../electron/providers/registry.cjs');
const { approvalAdapter } = require('../../electron/providers/registry.cjs');
const { startWorker } = require('../../electron/services/worker-transport.cjs');
const { startOrchestrator } = require('../../electron/services/orchestrator-transport.cjs');
const { createCommandApprovals } = require('../../electron/services/command-approvals.cjs');
const { antigravityLimits } = require('../../electron/providers/usage.cjs');
const { createWorkflowStore, prepareWorkflow } = require('../../electron/services/workflows.cjs');
const { trackAntigravityTerminal } = require('../../electron/providers/antigravity/terminal.cjs');
const { spawn } = require('node:child_process');

const driver = new AntigravityDriver();
const fixture = path.join(__dirname, '..', 'fixtures', 'antigravity-cli.cjs');
const nativeId = '12345678-1234-1234-1234-123456789abc';
const image = 'data:image/png;base64,AA==';

async function temp(t) {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-agy-test-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  return cwd;
}

function run(t, cwd, options) {
  const { configuration = {}, commandApprovals, prompt, ...settings } = options;
  const adapter = options.headless ? undefined : approvalAdapter(driver.id, { cwd, configuration, prompt, ...settings });
  const args = adapter?.args ?? driver.reportOnlyArgs(driver.getPromptArgs(prompt));
  const worker = startWorker(process.execPath, [fixture, ...args], cwd, driver, adapter, commandApprovals);
  t.after(() => worker.kill());
  const output = { worker, activity: [] };
  output.done = new Promise(resolve => worker.onExit(resolve));
  worker.onIdentity(id => { output.id = id; });
  worker.onActivity(entry => output.activity.push(entry));
  worker.onUsage(usage => { output.usage = usage; });
  return output;
}

test('Antigravity retoma, envia imagens, configura modelo e esforço e bifurca sem executar ferramentas', { timeout: 10000 }, async t => {
  const cwd = await temp(t);
  const settings = { configuration: { model: 'gemini-flash', effort: 'low' }, nativeId };
  const resumed = run(t, cwd, { ...settings, prompt: 'retomado', images: [image] });
  assert.deepEqual(await resumed.done, { exitCode: 0, report: 'retomado / image/png / gemini-flash / low', reportTail: 'retomado / image/png / gemini-flash / low' });
  assert.equal(resumed.id, nativeId);
  assert.equal(resumed.usage.current, 20);
  const fork = run(t, cwd, { ...settings, bootstrap: true });
  assert.equal((await fork.done).exitCode, 0);
  assert.equal((await fork.done).report, '');
  assert.notEqual(fork.id, nativeId);
});

test('Antigravity persiste apenas a aprovação do comando exato e captura repasses e cotas', { timeout: 10000 }, async t => {
  const cwd = await temp(t);
  const commandApprovals = createCommandApprovals(cwd);
  for (const [command, automatic, decision] of [['echo A', false, true], ['echo A', true, true], ['echo B', false, false]]) {
    const turn = run(t, cwd, { prompt: 'approval ' + command, commandApprovals });
    let cards = 0;
    turn.worker.onApproval(() => {
      const [approval] = turn.worker.approvals();
      if (!approval) return;
      cards++;
      assert.equal(approval.detail, command);
      assert.equal(approval.canRemember, true);
      assert.ok(turn.worker.decide(approval.id, decision, decision));
    });
    assert.equal((await turn.done).report, decision ? 'yes' : 'no');
    assert.equal(cards, Number(!automatic));
  }
  const handoff = run(t, cwd, { prompt: 'handoff', headless: true });
  assert.equal((await handoff.done).report, 'handoff');
  assert.equal(handoff.usage.current, 11);
  const breakdown = run(t, cwd, { prompt: 'handoff-breakdown', headless: true });
  assert.equal((await breakdown.done).report, 'handoff-breakdown');
  assert.equal(breakdown.usage.current, 11);
  assert.deepEqual(antigravityLimits({ command: { data: { groups: [{ buckets: [
    { id: 'short', name: 'Gemini', remaining_fraction: 0.42, reset_time: '2026-12-06T12:00:00Z', window: '5h' },
  ] }] } } }), [{ id: 'agy:0:short', name: 'Gemini', remaining: 42, resetsAt: 1796558400, minutes: 300 }]);
});

test('Antigravity executa workflow com etapa delegada, modelo próprio e imagens', { timeout: 10000 }, async t => {
  const cwd = await temp(t);
  const store = createWorkflowStore(cwd);
  const [workflow] = await store.save({ id: 'flow', name: 'Fluxo', start: 'child', steps: [
    { id: 'child', name: 'Delegada', execution: 'subagent', kind: 'text', text: 'worker', transitions: [],
      models: { antigravity: { model: 'gemini-flash', effort: 'low' } } },
  ] });
  const checked = prepareWorkflow(workflow, [], { request: 'Tarefa', message: 'Tarefa', images: [image], buildPrompt: String });
  const terminal = startOrchestrator({ command: process.execPath, prefix: [fixture], cwd, driver,
    configuration: { model: 'gemini-pro', effort: 'high' }, saveWorkflow: async () => {} });
  t.after(() => terminal.kill());
  const messages = [];
  terminal.onActivity(entry => messages.push(entry.text));
  terminal.startWorkflow(checked);
  while (terminal.state().running) await delay(20);
  assert.equal(terminal.state().workflow.status, 'completed');
  assert.ok(messages.some(text => text.includes('image/png / gemini-flash / low')));
});

test('Antigravity soma os tokens dos turnos ACP e preserva o total ao retomar', { timeout: 10000 }, async t => {
  const cwd = await temp(t);
  const terminal = startOrchestrator({ command: process.execPath, prefix: [fixture], cwd, driver,
    configuration: {}, nativeId, usage: { total: 40 } });
  t.after(() => terminal.kill());
  const values = [];
  terminal.onUsage(({ current, total }) => values.push([current, total]));
  for (const prompt of ['usage-breakdown', 'usage-total']) {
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
  assert.deepEqual(values, [[undefined, 40], [24, 64], [undefined, 64], [20, 84]]);
});

test('Antigravity registra ID e tokens da linha de status sem cruzar dois terminais', { timeout: 10000 }, async () => {
  const ids = [[], []];
  const trackers = ids.map(saved => trackAntigravityTerminal(process.execPath, process.env, status => saved.push(status)));
  const other = '87654321-1234-1234-1234-123456789abc';
  try {
    await Promise.all(trackers.map((tracker, index) => new Promise((resolve, reject) => {
      const shell = process.platform === 'win32' ? process.env.ComSpec ?? 'cmd.exe' : '/bin/sh';
      const { statusLine } = JSON.parse(tracker.args[1]);
      const args = process.platform === 'win32' ? ['/d', '/c', statusLine.command] : ['-c', statusLine.command];
      const child = spawn(shell, args, { env: tracker.env, stdio: ['pipe', 'ignore', 'ignore'] });
      child.once('error', reject);
      child.once('exit', code => code === 0 ? resolve() : reject(new Error('Falha ao registrar o ID.')));
      child.stdin.end(JSON.stringify({ conversation_id: [nativeId, other][index],
        context_window: { total_input_tokens: 100 + index, total_output_tokens: 7, current_usage: { input_tokens: 90 } } }));
    })));
  } finally { await Promise.all(trackers.map(tracker => tracker.close())); }
  assert.deepEqual(ids, [[{ id: nativeId, total: 107 }], [{ id: other, total: 108 }]]);
});
