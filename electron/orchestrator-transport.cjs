const { EventEmitter } = require('node:events');
const { configuredArgs } = require('./models.cjs');
const { startWorker } = require('./worker-transport.cjs');

function startOrchestrator({ command, prefix, cwd, driver, configuration, nativeId, newIdentity }) {
  const events = new EventEmitter();
  const queue = [];
  let worker;
  let running = false;
  let closing = false;
  let paused = false;

  async function drain() {
    if (running || closing) return;
    running = true;
    while (queue.length && !closing) {
      const { prompt, handoff, start, finish, label } = queue.shift();
      let result = { exitCode: 125, report: '' };
      try {
        if (start) await start();
        if (closing) {
          if (finish) await finish('pending');
          break;
        }
        const args = nativeId
          ? driver.getResumeArgs({ nativeId, background: true, prompt })
          : driver.getPromptArgs(prompt, newIdentity);
        const baseArgs = handoff ? driver.reportOnlyArgs(args) : args;
        worker = startWorker(command, [...prefix, ...configuredArgs(baseArgs, driver.id, configuration)], cwd, driver);
        events.emit('data', '\r\n' + label + '\r\n');
        worker.onData(data => events.emit('data', data));
        worker.onIdentity(id => {
          if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) return;
          nativeId = id;
          events.emit('identity', id);
        });
        if (paused) worker.pause();
        result = await new Promise(resolve => worker.onExit(resolve));
        if (result.exitCode !== 0) events.emit('data', '\r\n[O turno terminou com saída ' + result.exitCode + '.]\r\n');
      } catch (error) {
        events.emit('data', '\r\n[Falha ao iniciar o turno: ' + error.message + ']\r\n');
      } finally {
        worker = undefined;
      }
      if (finish) await finish(result.exitCode === 0 && result.report ? 'answered' : 'failed')
        .catch(error => events.emit('data', '\r\n[Falha ao registrar o repasse: ' + error.message + ']\r\n'));
    }
    running = false;
    if (closing) events.emit('exit', { exitCode: 0 });
  }

  function subscribe(event, callback) {
    events.on(event, callback);
    return { dispose: () => events.off(event, callback) };
  }
  return {
    push(turn) {
      if (closing || queue.length >= 32) return false;
      queue.push(turn);
      void drain();
      return true;
    },
    onData: callback => subscribe('data', callback),
    onExit: callback => subscribe('exit', callback),
    onIdentity: callback => subscribe('identity', callback),
    write() {},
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
