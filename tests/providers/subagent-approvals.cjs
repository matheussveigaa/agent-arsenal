const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createDrivers, approvalAdapter } = require('../../electron/providers/registry.cjs');
const { startOrchestrator } = require('../../electron/services/orchestrator-transport.cjs');
const { startWorker } = require('../../electron/services/worker-transport.cjs');

for (const driver of Object.values(createDrivers())) {
  test(`subagent permissions use the parent decision for ${driver.id}`, { timeout: 15000 }, async t => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-subagent-approval-'));
    t.after(() => fs.rm(cwd, { recursive: true, force: true }));
    const antigravity = driver.id === 'antigravity';
    const cli = path.join(cwd, antigravity ? 'agy.cjs' : driver.id);
    await fs.copyFile(path.join(__dirname, '../fixtures', antigravity ? 'antigravity-cli.cjs' : 'provider-cli.cjs'), cli);
    const host = startOrchestrator({ cwd, driver, configuration: {}, command: process.execPath, prefix: [cli] });
    const start = mode => {
      const file = 'handoff-test-unit-' + mode + '.txt';
      const command = 'write ' + file;
      const prompt = 'approval-test ' + JSON.stringify({ command });
      const adapter = approvalAdapter(driver.id, { args: driver.getPromptArgs(prompt, 'fixture'), cwd, configuration: {}, prompt });
      const child = startWorker(process.execPath, [cli, ...adapter.args], cwd, driver, adapter, undefined, undefined,
        host.acceptsSubagentApprovalsAutomatically);
      t.after(() => child.kill());
      const pending = new Promise(resolve => {
        const subscription = child.onApproval(() => { subscription.dispose(); resolve(); });
      });
      const done = new Promise(resolve => child.onExit(resolve));
      host.registerSubagentApprovals(child, driver.displayName, 'Validar escrita delegada');
      return { file: path.join(cwd, file), command, pending, done };
    };

    for (const mode of ['deny', 'allow', 'auto', 'close']) {
      const child = start(mode);
      // An idle parent can still present and answer a request from its child.
      await Promise.race([child.pending, child.done.then(result => assert.fail(JSON.stringify(result)))]);
      assert.equal(host.state().running, false);
      const [approval] = host.state().approvals;
      assert.equal(approval.detail, child.command);
      assert(approval.title.includes(driver.displayName));
      await assert.rejects(fs.access(child.file), { code: 'ENOENT' });
      if (mode === 'auto') host.setAutonomous(true);
      else if (mode === 'close') host.kill();
      else assert(host.decide(approval.id, mode === 'allow'));
      const written = mode === 'allow' || mode === 'auto';
      assert.equal((await child.done).report, written ? 'Permission granted' : 'Permission denied');
      assert.deepEqual(host.state().approvals, []);
      if (written) assert.equal(await fs.readFile(child.file, 'utf8'), 'approved');
      else await assert.rejects(fs.access(child.file), { code: 'ENOENT' });
      if (mode === 'auto') host.setAutonomous(false);
    }
  });
}
