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
  test(`modo autônomo aprova permissões automaticamente (${driver.id})`, { timeout: 15000 }, async t => {
    const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-autonomous-'));
    t.after(() => fs.rm(profile, { recursive: true, force: true }));

    const cwd = path.join(profile, 'project');
    await fs.mkdir(cwd, { recursive: true });
    const binary = path.join(cwd, driver.id);
    await fs.copyFile(fixture, binary);

    const session = startOrchestrator({
      cwd,
      configuration: {},
      driver,
      command: process.execPath,
      prefix: [binary],
      commandApprovals: createCommandApprovals(profile),
    });
    t.after(() => session.kill());

    assert.equal(session.state().autonomous, false);
    assert.equal(session.setAutonomous(true), true);
    assert.equal(session.state().autonomous, true);

    async function runTurn(prompt, onState) {
      const activity = [];
      const subActivity = session.onActivity(item => activity.push(item));
      try {
        await new Promise((resolve, reject) => {
          const sub = session.onState(() => {
            try {
              onState?.(session.state());
              if (!session.state().running) {
                sub.dispose();
                resolve();
              }
            } catch (error) {
              sub.dispose();
              reject(error);
            }
          });
          session.push({ prompt, label: 'Teste', message: 'Teste' });
        });
      } finally {
        subActivity.dispose();
      }
      return activity;
    }

    const variants = driver.id === 'codex'
      ? [undefined, 'extra', 'network', 'human']
      : [undefined, 'extra', 'edit'];

    for (const variant of variants) {
      const activity = await runTurn('approval-test ' + JSON.stringify({ command: 'echo auto', variant }), state => {
        assert.equal(state.approvals.length, 0);
      });
      assert.equal(activity.find(item => item.kind === 'assistant')?.text, 'Permission granted');
      assert.ok(activity.some(item => item.kind === 'notice' && item.text.includes('modo autônomo')));
    }

    let questionId;
    const questionActivity = await runTurn('chat-interaction', state => {
      assert.equal(state.approvals.length, 0);
      if (!questionId && state.questions.length === 1) {
        questionId = state.questions[0].id;
        assert.equal(session.answer(questionId, [['Curto']]), true);
      }
    });
    assert.ok(questionId);
    assert.equal(questionActivity.find(item => item.kind === 'assistant')?.text, 'Resposta em partes');

    assert.equal(session.setAutonomous(false), true);
    assert.equal(session.state().autonomous, false);

    // Turning autonomous on while a permission request is pending approves it immediately.
    let sawPending = false;
    const pendingActivity = await runTurn('approval-test ' + JSON.stringify({ command: 'echo pending' }), state => {
      if (state.approvals.length === 1 && !sawPending) {
        sawPending = true;
        assert.equal(session.setAutonomous(true), true);
      }
    });
    assert.equal(sawPending, true);
    assert.equal(pendingActivity.find(item => item.kind === 'assistant')?.text, 'Permission granted');
    assert.ok(pendingActivity.some(item => item.kind === 'notice' && item.text.includes('modo autônomo')));
    assert.equal(session.state().approvals.length, 0);

    // Turning autonomous off restores manual approval.
    assert.equal(session.setAutonomous(false), true);
    let denied = false;
    const manualActivity = await runTurn('approval-test ' + JSON.stringify({ command: 'echo pending' }), state => {
      if (state.approvals.length === 1 && !denied) {
        denied = true;
        assert.equal(session.decide(state.approvals[0].id, false), true);
      }
    });
    assert.equal(denied, true);
    assert.equal(manualActivity.find(item => item.kind === 'assistant')?.text, 'Permission denied');
  });
}
