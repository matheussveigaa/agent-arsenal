const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { ClaudeCodeDriver, CodexDriver, AntigravityDriver } = require('../../electron/providers/registry.cjs');
const { startOrchestrator } = require('../../electron/services/orchestrator-transport.cjs');
const { buildSkillRequest } = require('../../electron/services/session-skills.cjs');

const skill = { id: 'multi-a', scope: 'project', name: 'Skill multi teste A', instructions: 'Instrução A' };
const turn = { prompt: buildSkillRequest('chat-mcp-test', [skill]), message: 'chat-mcp-test',
  skills: [skill], label: 'chat-mcp-test' };

function stateWhen(terminal, matches) {
  return new Promise(resolve => {
    const subscription = terminal.onState(() => {
      const state = terminal.state();
      if (!matches(state)) return;
      subscription.dispose();
      resolve(state);
    });
  });
}

for (const driver of [new ClaudeCodeDriver(), new CodexDriver(), new AntigravityDriver()]) {
  test(`skills e delegação via MCP no chat de ${driver.id}`, { timeout: 10000 }, async t => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-mcp-'));
    const provider = path.join(cwd, driver.id);
    const agy = driver.id === 'antigravity';
    const fixture = name => path.join(__dirname, '..', 'fixtures', name);
    await Promise.all([fs.copyFile(fixture(agy ? 'antigravity-cli.cjs' : 'provider-cli.cjs'), provider),
      fs.copyFile(fixture('chat-mcp-client.cjs'), path.join(cwd, 'chat-mcp-client.cjs'))]);
    const launches = [];
    const terminal = startOrchestrator({ command: process.execPath, prefix: [provider], cwd, driver,
      configuration: {}, newIdentity: '87654321-1234-1234-1234-123456789abc',
      loadSkills: async () => [skill], launchChatChild: async child => {
        launches.push({ driver: child.driver, task: child.task });
        return { id: 'child-id' };
      },
    });
    t.after(async () => {
      terminal.kill();
      await fs.rm(cwd, { recursive: true, force: true });
    });
    const activity = [];
    terminal.onActivity(entry => activity.push(entry));
    const pending = stateWhen(terminal, state => state.approvals.length);
    terminal.push(turn);
    const { approvals: [denied] } = await pending;
    assert.equal(denied.detail, 'Tarefa recusada pelo chat');
    assert.equal(denied.canRemember, false);
    terminal.push(turn);
    assert.deepEqual(terminal.removeMessage(terminal.state().pendingMessages[0].id),
      { message: turn.message, images: [], skills: [{ id: skill.id, scope: skill.scope }] });

    const next = stateWhen(terminal, state => state.approvals.some(item => item.id !== denied.id));
    assert(terminal.decide(denied.id, false));
    const { approvals: [allowed] } = await next;
    assert.equal(allowed.detail, 'Conferir a documentação pelo chat');
    assert.deepEqual(launches, []);
    const finished = stateWhen(terminal, state => !state.running);
    assert(terminal.decide(allowed.id, true));
    await finished;
    assert.deepEqual(launches, [{ driver: driver.id, task: allowed.detail }]);
    assert.deepEqual(activity.filter(entry => entry.kind === 'error'), []);
    assert(activity.some(entry => entry.text === 'Skills aplicadas · ' + skill.name));
    assert(activity.some(entry => entry.text === 'Integração MCP verificada por ' + driver.id));
    const events = async () => (await fs.readFile(path.join(cwd, 'events.log'), 'utf8')).trim().split('\n').map(JSON.parse);
    const { value } = (await events()).find(event => event.value.mcpUrl);
    await assert.rejects(fetch(value.mcpUrl));

    const waitingToInterrupt = stateWhen(terminal, state => state.approvals.length);
    terminal.push(turn);
    await waitingToInterrupt;
    const interrupted = stateWhen(terminal, state => !state.running);
    terminal.interrupt();
    assert.deepEqual((await interrupted).approvals, []);
    assert.equal(launches.length, 1);
    if (agy) assert.deepEqual((await events()).filter(event => event.value.mcpSession).map(event => event.value.resumed), [false, true]);
  });
}
