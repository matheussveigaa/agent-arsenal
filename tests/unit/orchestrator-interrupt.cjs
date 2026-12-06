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
  console.log('Interrupção e retomada do orquestrador verificadas.');
})().catch(error => { console.error(error); process.exitCode = 1; });
