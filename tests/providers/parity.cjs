const assert = require('node:assert/strict');
const { test } = require('node:test');
const providerMetadata = require('../../shared/providers.json');
const {
  CLIDriver,
  createDrivers,
  listProviderIds,
  getProviderMetadata,
  approvalAdapter,
} = require('../../electron/providers/registry.cjs');

const expectedProviders = ['claude', 'codex', 'antigravity'];

test('registro de provedores mantém paridade completa com shared/providers.json', () => {
  const ids = listProviderIds();
  assert.deepEqual(ids.sort(), [...expectedProviders].sort());

  const drivers = createDrivers();
  assert.deepEqual(Object.keys(drivers).sort(), [...expectedProviders].sort());

  for (const id of ids) {
    const meta = getProviderMetadata(id);
    assert.ok(meta, `metadados ausentes para ${id}`);
    assert.equal(meta.id, id);
    assert.equal(typeof meta.displayName, 'string');
    assert.ok(meta.displayName.length > 0);
    assert.equal(typeof meta.cli, 'string');
    assert.ok(meta.mcpCommand.includes(meta.cli));
    assert.match(meta.mcpDocs, /^https:\/\//);

    const driver = drivers[id];
    assert.ok(driver instanceof CLIDriver, `driver ${id} deve estender CLIDriver`);
    assert.equal(driver.id, id);
    assert.equal(driver.displayName, meta.displayName);
    assert.equal(driver.binaryName, meta.cli);
  }
});

for (const id of Object.keys(providerMetadata)) {
  test(`contrato de driver e adapter de aprovação (${id})`, () => {
    const driver = createDrivers()[id];
    const requiredMethods = [
      'detectBinaryPath',
      'diagnostic',
      'authStatus',
      'getInteractiveArgs',
      'getPromptArgs',
      'getResumeArgs',
      'reportOnlyArgs',
      'workerEvent',
      'parseGuardrailTrigger',
    ];
    for (const method of requiredMethods) {
      assert.equal(typeof driver[method], 'function', `${id}.${method} deve ser função`);
    }

    const sessionId = '12345678-1234-1234-1234-123456789abc';
    const interactive = driver.getInteractiveArgs('olá', sessionId);
    assert.ok(Array.isArray(interactive) && interactive.includes('olá'));

    const promptArgs = driver.getPromptArgs('tarefa', sessionId);
    assert.ok(Array.isArray(promptArgs) && promptArgs.includes('tarefa'));

    const resumeBg = driver.getResumeArgs({ nativeId: sessionId, background: true, prompt: 'continue' });
    assert.ok(Array.isArray(resumeBg) && resumeBg.includes(sessionId) && resumeBg.includes('continue'));

    const reportOnly = driver.reportOnlyArgs(promptArgs);
    assert.ok(Array.isArray(reportOnly) && reportOnly.length > promptArgs.length);

    const adapter = approvalAdapter(id, {
      args: promptArgs,
      cwd: process.cwd(),
      configuration: {},
      prompt: 'teste',
      reportOnlyArgs: args => driver.reportOnlyArgs(args),
    });
    assert.ok(adapter, `approvalAdapter ausente para ${id}`);
    assert.ok(Array.isArray(adapter.args));
    assert.equal(typeof adapter.start, 'function');
    assert.equal(typeof adapter.receive, 'function');
  });
}
