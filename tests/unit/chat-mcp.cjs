const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { ClaudeCodeDriver, CodexDriver, AntigravityDriver } = require('../../electron/providers/registry.cjs');
const { startOrchestrator } = require('../../electron/services/orchestrator-transport.cjs');
const { buildSkillRequest } = require('../../electron/services/session-skills.cjs');
const { mcpModels } = require('../fixtures/chat-mcp-client.cjs');
const { explicitSubagentOptions } = require('../../electron/providers/models.cjs');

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
  test(`modelo explícito preserva a escolha e esforço parcial é validado em ${driver.id}`, () => {
    const catalog = [
      { id: 'default', resolvedId: 'provider-model-v1', efforts: ['low', 'high'], isDefault: true, defaultEffort: 'low' },
      { id: 'custom', efforts: ['medium'], defaultEffort: 'medium' },
    ];
    const inherited = { model: 'default', effort: 'high' };
    assert.deepEqual(explicitSubagentOptions(driver.id, inherited, { model: 'custom' }, catalog),
      { model: 'custom', effort: 'medium' });
    assert.deepEqual(explicitSubagentOptions(driver.id, {}, { effort: 'high' }, catalog),
      { model: 'default', effort: 'high' });
    assert.deepEqual(explicitSubagentOptions(driver.id, inherited, { model: 'provider-model-v1', effort: 'high' }, catalog),
      { model: 'default', effort: 'high' });
    assert.throws(() => explicitSubagentOptions(driver.id, inherited, { model: 'custom', effort: 'high' }, catalog),
      /Esforços disponíveis: medium/);
    assert.throws(() => explicitSubagentOptions(driver.id, inherited, { model: 'custom' }, []), /Catálogo.*indisponível/);
  });

  test(`skills e delegação via MCP no chat de ${driver.id}`, { timeout: 10000 }, async t => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-mcp-'));
    const provider = path.join(cwd, driver.id);
    const agy = driver.id === 'antigravity';
    const fixture = name => path.join(__dirname, '..', 'fixtures', name);
    await Promise.all([fs.copyFile(fixture(agy ? 'antigravity-cli.cjs' : 'provider-cli.cjs'), provider),
      fs.copyFile(fixture('chat-mcp-client.cjs'), path.join(cwd, 'chat-mcp-client.cjs'))]);
    const launches = [];
    const linked = [];
    let admit;
    let admitted;
    const admission = new Promise(resolve => { admit = resolve; });
    const observedAdmission = new Promise(resolve => { admitted = resolve; });
    const terminal = startOrchestrator({ command: process.execPath, prefix: [provider], cwd, driver,
      configuration: {}, newIdentity: '87654321-1234-1234-1234-123456789abc',
      loadSkills: async () => [skill],
      loadModels: async () => [{ id: mcpModels[driver.id], efforts: ['low', 'high'], isDefault: true }],
      listChatChildren: async () => linked,
      launchChatChild: async child => {
        if (child.task === 'Tarefa que aguarda vaga') {
          child.onWait();
          await admission;
          child.signal.throwIfAborted();
        }
        launches.push({ driver: child.driver, task: child.task, ...child.configuration });
        linked.push({ id: child.id, task: child.task, provider: child.driver, ...child.configuration,
          startedAt: new Date().toISOString(), status: 'running' });
        if (child.task === 'Tarefa que aguarda vaga') admitted();
        return { id: child.id };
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
    assert.match(denied.detail, /Modelo: padrão do provedor \(automático\)/);
    assert.match(denied.detail, /Tarefa recusada pelo chat/);
    assert.equal(denied.canRemember, false);
    terminal.push(turn);
    assert.deepEqual(terminal.removeMessage(terminal.state().pendingMessages[0].id),
      { message: turn.message, images: [], skills: [{ id: skill.id, scope: skill.scope }] });

    const next = stateWhen(terminal, state => state.approvals.some(item => item.id !== denied.id));
    assert(terminal.decide(denied.id, false));
    const { approvals: [allowed] } = await next;
    assert(allowed.detail.includes(driver.displayName));
    assert(allowed.detail.includes(`Modelo: ${mcpModels[driver.id]} (escolhido)`));
    assert.match(allowed.detail, /Esforço: high \(escolhido\)/);
    assert.deepEqual(launches, []);
    const finished = stateWhen(terminal, state => !state.running);
    assert(terminal.decide(allowed.id, true));
    await finished;
    assert.deepEqual(launches, [{ driver: driver.id, task: 'Conferir a documentação pelo chat', model: mcpModels[driver.id], effort: 'high' }]);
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

    const queuedApproval = stateWhen(terminal, state => state.approvals.length);
    terminal.push({ prompt: 'chat-mcp-queued-test' });
    const { approvals: [queued] } = await queuedApproval;
    const queueTurnDone = stateWhen(terminal, state => !state.running);
    assert(terminal.decide(queued.id, true));
    await queueTurnDone;
    assert(activity.some(entry => entry.text === 'Subagente na fila confirmado'));
    assert.equal(launches.length, 1);
    admit();
    await observedAdmission;
    assert.equal(launches.length, 2);
  });
}
