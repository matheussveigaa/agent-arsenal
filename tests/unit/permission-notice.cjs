const assert = require('node:assert/strict');
const { ClaudeCodeDriver, CodexDriver } = require('../../electron/providers/registry.cjs');
const { startWorker } = require('../../electron/services/worker-transport.cjs');

async function run(event, driver = new ClaudeCodeDriver()) {
  const worker = startWorker(process.execPath, ['-e', 'console.log(' + JSON.stringify(JSON.stringify(event)) + ')'], process.cwd(), driver);
  const activity = [];
  worker.onActivity(part => activity.push(part));
  const result = await new Promise(resolve => worker.onExit(resolve));
  return { activity, result };
}

(async () => {
  const denied = await run({ type: 'result', result: 'Tarefa incompleta', permission_denials: [{ tool_name: 'Bash' }] });
  assert.equal(denied.result.report, 'Tarefa incompleta');
  assert(denied.activity.some(part => part.kind === 'notice' && part.text.includes('por falta de permissão')));
  const normal = await run({ type: 'result', result: 'Concluído', permission_denials: [] });
  assert.equal(normal.result.report, 'Concluído');
  assert(!normal.activity.some(part => part.kind === 'notice'));
  const codex = await run({ type: 'item.completed', item: { type: 'command_execution', command: 'mkdir example', status: 'declined' } }, new CodexDriver());
  assert(codex.activity.some(part => part.kind === 'notice' && part.text.includes('recusou')));
  const completed = await run({ type: 'item.completed', item: { type: 'command_execution', command: 'mkdir example', status: 'completed', exit_code: 0 } }, new CodexDriver());
  assert(!completed.activity.some(part => part.kind === 'notice'));
  console.log('Avisos de permissão dos provedores verificados.');
})().catch(error => { console.error(error); process.exitCode = 1; });
