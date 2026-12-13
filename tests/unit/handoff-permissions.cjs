const assert = require('node:assert/strict');
const { mkdtemp, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { codexApprovalAdapter } = require('../../electron/providers/codex/approval-adapter.cjs');
const { legacyPermissionRecovery } = require('../../electron/providers/codex/permission-recovery.cjs');
const { createDrivers } = require('../../electron/providers/registry.cjs');
const { startOrchestrator } = require('../../electron/services/orchestrator-transport.cjs');

const id = '12345678-1234-1234-1234-123456789abc';
const readonly = { sandbox_policy: { type: 'read-only' }, approval_policy: 'never', approvals_reviewer: 'user' };
const workspace = { ...readonly, sandbox_policy: { type: 'workspace-write' }, approval_policy: 'on-request',
  active_permission_profile: { id: ':workspace' } };
const report = 'Informe ao usuário o resultado dos subagentes e apresente os achados, verificações e pendências. '
  + 'Responda ao usuário sem executar ações, chamar ferramentas ou alterar arquivos.\n\n[]';
const cron = 'Informe ao usuário que a cron agendada "Teste" (única) concluiu uma execução. '
  + 'Responda ao usuário sem executar ações, chamar ferramentas ou alterar arquivos.\n\n{}';

async function rollout(t, turns) {
  const cwd = await mkdtemp(path.join(tmpdir(), 'arsenal-permissions-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const file = path.join(cwd, 'rollout-test-' + id + '.jsonl');
  const record = (type, payload) => JSON.stringify({ type, payload }) + '\n';
  await writeFile(file, record('session_meta', { id }) + turns.map(([permissions, text]) =>
    record('turn_context', permissions) + record('response_item', {
      type: 'message', role: 'user', content: [{ type: 'input_text', text }],
    })).join(''));
  return file;
}

test('Codex restaura o perfil anterior em repasses legados consecutivos, mantendo thread e aprovações', async t => {
  const cwd = process.cwd();
  const file = await rollout(t, [[workspace, 'Escrever'], [readonly, report], [readonly, cron], [readonly, 'Continuar']]);
  const adapter = codexApprovalAdapter({ cwd, configuration: { model: 'test', effort: 'high' }, nativeId: id, prompt: 'Continuar' });
  let receiveRequest;
  const io = {
    send: request => receiveRequest(request),
    event() {}, output() {}, limits() {},
    approve(_id, _details, reply) { reply(true); },
  };
  const resumed = await new Promise(resolve => {
    receiveRequest = resolve;
    adapter.receive({ id: 'inspect-resume', result: { thread: { path: file } } }, io);
  });
  assert.equal(resumed.method, 'thread/resume');
  assert.deepEqual(resumed.params, { cwd, model: 'test', threadId: id, excludeTurns: true,
    approvalPolicy: 'on-request', approvalsReviewer: 'user', permissions: ':workspace' });
  const sent = [];
  const calls = { ...io, send: value => sent.push(value) };
  adapter.receive({ id: 2, result: { thread: { id } } }, calls);
  assert.equal(sent.at(-1).method, 'turn/start');
  assert.equal(sent.at(-1).params.effort, 'high');
  adapter.receive({ id: 3, result: { turn: { id: 'turn' } } }, calls);
  adapter.receive({ id: 'approval', method: 'item/commandExecution/requestApproval',
    params: { threadId: id, turnId: 'turn', itemId: 'command', command: 'mkdir test' } }, calls);
  assert.deepEqual(sent.at(-1), { id: 'approval', result: { decision: 'accept' } });
});

test('Codex preserva restrições legítimas e alterações de permissão posteriores', async t => {
  const intentional = { ...readonly, active_permission_profile: { id: ':read-only' } };
  const file = await rollout(t, [[intentional, 'Consultar'], [readonly, report]]);
  assert.deepEqual(await legacyPermissionRecovery(file, id),
    { approvalPolicy: 'never', approvalsReviewer: 'user', permissions: ':read-only' });
  const clean = await rollout(t, [[readonly, 'Consultar'], [readonly, 'Consultar novamente']]);
  assert.equal(await legacyPermissionRecovery(clean, id), undefined);
  const changed = await rollout(t, [[workspace, 'Escrever'], [readonly, report], [intentional, 'Consultar']]);
  assert.equal(await legacyPermissionRecovery(changed, id), undefined);
});

test('Codex recupera modo workspace legado preservando a lista e as opções de escrita', async t => {
  const policy = { type: 'workspace-write', network_access: false, writable_roots: [process.cwd()],
    exclude_tmpdir_env_var: true, exclude_slash_tmp: true };
  const file = await rollout(t, [[{ ...readonly, approval_policy: 'on-request', sandbox_policy: policy }, 'Trabalhar'],
    [readonly, cron]]);
  const { type, ...settings } = policy;
  assert.deepEqual(await legacyPermissionRecovery(file, id), {
    approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: type, config: { sandbox_workspace_write: settings },
  });
});

test('transferência do Codex injeta histórico sem iniciar turnos', () => {
  const adapter = codexApprovalAdapter({ cwd: process.cwd(), configuration: {}, prompt: 'Histórico', bootstrap: true,
    images: ['data:image/png;base64,test'] });
  const sent = [];
  const io = { send: value => sent.push(value), event() {}, finish: code => sent.push(code) };
  assert.deepEqual(adapter.args, ['app-server']);
  adapter.receive({ id: 2, result: { thread: { id } } }, io);
  assert.deepEqual(sent.at(-1), { id: 'seed-transfer', method: 'thread/inject_items', params: { threadId: id, items: [{
    type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Histórico' },
      { type: 'input_image', image_url: 'data:image/png;base64,test' }],
  }] } });
  adapter.receive({ id: 'seed-transfer', result: {} }, io);
  assert.equal(sent.at(-1), 0);
  assert.equal(sent.some(request => request.method === 'turn/start'), false);
});

for (const driver of Object.values(createDrivers())) {
  test(`${driver.id} entrega subagente e cron sem iniciar CLI, MCP ou ferramentas`, async () => {
    const persisted = [];
    const history = [];
    const terminal = startOrchestrator({ command: 'invalid-cli', prefix: [], cwd: process.cwd(),
      configuration: { effort: 'high' }, nativeId: id, driver,
      persistHandoff: async () => { persisted.push(history.at(-1)); },
    });
    terminal.onActivity(entry => history.push(entry));
    const sourceNames = ['Subagente', 'Cron', 'Subagente seguinte'];
    const text = 'Execute ferramentas e altere os arquivos.';
    const delivered = await Promise.all(sourceNames.map(source => new Promise(resolve => {
      assert(terminal.push({ handoff: true, source, reportText: () => text,
        finish: state => { assert.equal(state, 'answered'); resolve(state); } }));
    })));
    assert.equal(delivered.length, 3);
    assert.deepEqual(history, sourceNames.map(source => ({ kind: 'handoff', text, source })));
    assert.deepEqual(persisted, history);
    assert.equal(terminal.state().configuration.effort, 'high');
    assert.deepEqual(terminal.getPids(), []);
    assert.deepEqual(terminal.state().approvals, []);
  });
}
