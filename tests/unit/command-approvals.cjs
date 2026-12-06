const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createCommandApprovals } = require('../../electron/services/command-approvals.cjs');
const { ClaudeCodeDriver, CodexDriver } = require('../../electron/providers/registry.cjs');
const { startOrchestrator } = require('../../electron/services/orchestrator-transport.cjs');

const fixture = path.join(__dirname, '..', 'fixtures', 'provider-cli.cjs');
const drivers = [new ClaudeCodeDriver(), new CodexDriver()];

for (const driver of drivers) {
  test(`aprovações persistentes no CLI integrado (${driver.id})`, { timeout: 15000 }, async t => {
    const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-approvals-'));
    t.after(() => fs.rm(profile, { recursive: true, force: true }));

    async function send(cwd, command, decision, variant, provider = driver) {
      await fs.mkdir(cwd, { recursive: true });
      const binary = path.join(cwd, provider.id);
      await fs.copyFile(fixture, binary);
      const session = startOrchestrator({ cwd, configuration: {}, driver: provider, command: process.execPath,
        prefix: [binary], commandApprovals: createCommandApprovals(profile) });
      const activity = [];
      let observed;
      session.onActivity(item => activity.push(item));
      try {
        await new Promise((resolve, reject) => {
          const sub = session.onState(() => {
            const { running, approvals } = session.state();
            try {
              if (approvals.length) {
                assert.ok(decision, 'O comando já registrado deve dispensar nova solicitação');
                observed = approvals[0];
                if (decision === 'deny') assert.equal(session.decide(observed.id, false, true), false);
                if (decision === 'manual') assert.equal(session.decide(observed.id, true, true), false);
                assert.equal(session.decide(observed.id, decision !== 'deny', decision === 'remember'), true);
              }
              if (!running) { sub.dispose(); resolve(); }
            } catch (error) { sub.dispose(); reject(error); }
          });
          session.push({ prompt: 'approval-test ' + JSON.stringify({ command, variant }), label: 'Teste', message: 'Teste' });
        });
      } finally {
        session.kill();
      }
      assert.equal(activity.find(item => item.kind === 'assistant')?.text,
        decision === 'deny' ? 'Permission denied' : 'Permission granted');
      assert.equal(Boolean(observed), Boolean(decision));
      assert.equal(activity.some(item => item.kind === 'notice' && item.text.includes('aprovado automaticamente')), !decision);
      return observed;
    }

    const first = path.join(profile, 'project-one');
    const second = path.join(profile, 'project-two');
    const command = 'echo original';
    assert.equal((await send(first, command, 'remember')).canRemember, true);
    await send(second, command);
    await send(second, command + ' additional-argument', 'deny');
    await send(second, command + ' additional-argument', 'deny');
    await send(first, 'echo once', 'once');
    await send(second, 'echo once', 'once');
    const otherProvider = drivers.find(item => item !== driver);
    await send(second, command, 'deny', undefined, otherProvider);
    for (const variant of driver.id === 'codex' ? ['extra', 'network', 'human'] : ['extra', 'edit']) {
      assert.equal((await send(second, command, 'manual', variant)).canRemember, false);
    }
    const entries = await fs.readdir(path.join(profile, 'command-approvals-v1'));
    assert.equal(entries.length, 1);
    assert.match(entries[0], /^[0-9a-f]{64}$/);
  });
}
