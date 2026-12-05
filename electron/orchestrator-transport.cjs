const { EventEmitter } = require('node:events');
const { randomUUID } = require('node:crypto');
const { configuredArgs } = require('./models.cjs');
const { startWorker } = require('./worker-transport.cjs');
const { approvalAdapter } = require('./approval-adapters.cjs');

function startOrchestrator({ command, prefix, cwd, driver, configuration, nativeId, newIdentity }) {
  const events = new EventEmitter();
  const queue = [];
  let worker;
  let running = false;
  let closing = false;
  let paused = false;
  let interrupted = false;

  function state() {
    return {
      running, queued: queue.length, approvals: worker?.approvals() ?? [],
      pendingMessages: queue.filter(turn => !turn.handoff).map(({ id, message }) => ({ id, message })),
    };
  }
  function activity(kind, text) { events.emit('activity', { kind, text }); }

  async function drain() {
    if (running || closing) return;
    running = true;
    while (queue.length && !closing) {
      const { prompt, handoff, start, finish, label, message, source } = queue.shift();
      interrupted = false;
      events.emit('state');
      let result = { exitCode: 125, report: '' };
      try {
        if (start) await start();
        if (closing || interrupted) {
          if (finish) await finish('pending');
          if (closing) break;
          continue;
        }
        const args = nativeId
          ? driver.getResumeArgs({ nativeId, background: true, prompt })
          : driver.getPromptArgs(prompt, newIdentity);
        const baseArgs = handoff ? driver.reportOnlyArgs(args) : args;
        const configured = configuredArgs(baseArgs, driver.id, configuration);
        const adapter = !handoff && approvalAdapter(driver.id, { args: configured, cwd, configuration, nativeId, prompt });
        worker = startWorker(command, [...prefix, ...(adapter ? adapter.args : configured)], cwd, driver, adapter);
        events.emit('data', '\r\n' + label + '\r\n');
        events.emit('activity', { kind: handoff ? 'handoff' : 'user', text: message, source });
        worker.onData(data => events.emit('data', data));
        worker.onActivity(part => events.emit('activity', part));
        worker.onApproval(() => events.emit('state'));
        worker.onIdentity(id => {
          if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) return;
          nativeId = id;
          events.emit('identity', id);
        });
        if (paused) worker.pause();
        result = await new Promise(resolve => worker.onExit(resolve));
        if (interrupted) {
          activity('notice', 'Execução interrompida.');
        } else if (result.exitCode !== 0) {
          const message = 'O turno terminou com código de saída ' + result.exitCode + '.';
          events.emit('data', '\r\n[' + message + ']\r\n');
          activity('error', message);
        }
      } catch (error) {
        events.emit('data', '\r\n[Falha ao iniciar o turno: ' + error.message + ']\r\n');
        activity('error', 'Falha ao iniciar o turno. ' + error.message);
      } finally {
        worker = undefined;
      }
      if (finish) await finish(!interrupted && result.exitCode === 0 && result.report ? 'answered' : 'failed')
        .catch(error => {
          events.emit('data', '\r\n[Falha ao registrar o repasse: ' + error.message + ']\r\n');
          activity('error', 'Falha ao registrar o repasse. ' + error.message);
        });
    }
    running = false;
    events.emit('state');
    if (closing) events.emit('exit', { exitCode: 0 });
  }

  function subscribe(event, callback) {
    events.on(event, callback);
    return { dispose: () => events.off(event, callback) };
  }
  return {
    push(turn) {
      if (closing || queue.length >= 32) return false;
      queue.push({ ...turn, id: randomUUID() });
      if (running) events.emit('state');
      else void drain();
      return true;
    },
    removeMessage(id) {
      const index = queue.findIndex(turn => !turn.handoff && turn.id === id);
      if (closing || index < 0) return false;
      queue.splice(index, 1);
      events.emit('state');
      return true;
    },
    onData: callback => subscribe('data', callback),
    onExit: callback => subscribe('exit', callback),
    onIdentity: callback => subscribe('identity', callback),
    onActivity: callback => subscribe('activity', callback),
    onState: callback => subscribe('state', callback),
    state,
    decide: (id, allowed) => !closing && !interrupted && worker?.decide(id, allowed),
    interrupt() {
      if (!running || interrupted || closing) return;
      interrupted = true;
      if (worker) { worker.resume(); worker.kill(); }
    },
    write(data) { if (data.includes('\x03')) this.interrupt(); },
    resize() {},
    pause() { paused = true; worker?.pause(); },
    resume() { paused = false; worker?.resume(); },
    kill() {
      if (closing) return;
      closing = true;
      queue.length = 0;
      if (worker) { worker.resume(); worker.kill(); }
      else if (!running) queueMicrotask(() => events.emit('exit', { exitCode: 0 }));
    },
  };
}

module.exports = { startOrchestrator };
