const assert = require('node:assert/strict');
const { startOrchestrator } = require('../../electron/services/orchestrator-transport.cjs');

const driver = {
  id: 'test',
  getPromptArgs: prompt => ['-e', prompt],
  getResumeArgs: ({ prompt }) => ['-e', prompt],
  reportOnlyArgs: args => args,
  workerEvent: () => null,
};
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(condition) {
  for (let i = 0; i < 100; i++) { if (condition()) return; await delay(50); }
  throw new Error('Tempo esgotado aguardando o orquestrador');
}

(async () => {
  const terminal = startOrchestrator({ command: process.execPath, prefix: [], cwd: process.cwd(), driver, configuration: {} });
  const activity = [];
  terminal.onActivity(part => activity.push(part));
  terminal.push({ prompt: 'console.log("started"); setTimeout(() => console.log("too late"), 10000)', label: 'first', message: 'first' });
  await waitFor(() => activity.some(part => part.text.includes('started')));
  terminal.interrupt();
  await waitFor(() => !terminal.state().running);
  assert(activity.some(part => part.text === 'Execução interrompida.'));
  assert(!activity.some(part => part.text.includes('too late')));
  terminal.push({ prompt: 'console.log("next turn")', label: 'next', message: 'next' });
  await waitFor(() => !terminal.state().running);
  assert(activity.some(part => part.text.includes('next turn')));
  terminal.push({ prompt: 'setTimeout(() => {}, 10000)', label: 'third', message: 'third' });
  terminal.write('\x03');
  await waitFor(() => !terminal.state().running);
  assert.equal(activity.filter(part => part.text === 'Execução interrompida.').length, 2);

  // Force-send interrupts running turn and jumps ahead of already-queued items
  terminal.push({ prompt: 'console.log("slow-start"); setTimeout(() => console.log("slow-never"), 10000)', label: 'slow', message: 'slow' });
  await waitFor(() => activity.some(part => part.text.includes('slow-start')));
  const queuedOk = terminal.push({ prompt: 'console.log("queued-later")', label: 'queued', message: 'queued' });
  assert.equal(queuedOk, true);
  const forcedOk = terminal.push({ prompt: 'console.log("forced-first")', label: 'forced', message: 'forced' }, { force: true });
  assert.equal(forcedOk, true);
  await waitFor(() => !terminal.state().running);
  const forcedIdx = activity.findIndex(part => part.text.includes('forced-first'));
  const queuedIdx = activity.findIndex(part => part.text.includes('queued-later'));
  assert(forcedIdx >= 0, 'mensagem forçada deveria ter executado');
  assert(queuedIdx > forcedIdx, 'mensagem forçada deveria executar antes da fila anterior');
  assert(!activity.some(part => part.text.includes('slow-never')));

  // forceMessage promotes an already-queued message and interrupts the running turn
  terminal.push({ prompt: 'console.log("slow2-start"); setTimeout(() => console.log("slow2-never"), 10000)', label: 'slow2', message: 'slow2' });
  await waitFor(() => activity.some(part => part.text.includes('slow2-start')));
  terminal.push({ prompt: 'console.log("queued-a")', label: 'qa', message: 'qa' });
  assert.equal(terminal.push({ id: 'promote-id', prompt: 'console.log("promoted-b")', label: 'qb', message: 'qb' }), true);
  assert.equal(terminal.forceMessage('promote-id'), true);
  await waitFor(() => !terminal.state().running);
  const promotedIdx = activity.findIndex(part => part.text.includes('promoted-b'));
  const qaIdx = activity.findIndex(part => part.text.includes('queued-a'));
  assert(promotedIdx >= 0, 'mensagem promovida deveria ter executado');
  assert(qaIdx > promotedIdx, 'mensagem promovida deveria executar antes de queued-a');
  assert(!activity.some(part => part.text.includes('slow2-never')));

  console.log('Interrupção, retomada e envio forçado do orquestrador verificados.');
})().catch(error => { console.error(error); process.exitCode = 1; });
