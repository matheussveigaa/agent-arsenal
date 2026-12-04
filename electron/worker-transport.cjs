const { spawn, execFile } = require('node:child_process');
const { EventEmitter } = require('node:events');
const path = require('node:path');

function startWorker(command, args, cwd, driver) {
  const windows = process.platform === 'win32';
  const processHandle = spawn(command, args, {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: !windows,
    windowsHide: true,
  });
  const events = new EventEmitter();
  let line = '';
  let oversized = false;
  let report = '';
  let spawnFailed = false;
  let closed = false;
  const output = value => {
    if (typeof value !== 'string' || !value) return;
    const clean = value.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
    if (clean) events.emit('data', clean.replace(/\r?\n/g, '\r\n') + '\r\n');
  };
  function decode(text) {
    if (!text.trim()) return;
    let event;
    try { event = JSON.parse(text); } catch { output(text); return; }
    const update = driver.workerEvent(event);
    if (update?.nativeId) events.emit('identity', update.nativeId);
    if (update?.report) report = update.report.slice(0, 8000);
    if (update?.output) output(update.output);
  }
  processHandle.stdout.setEncoding('utf8').on('data', chunk => {
    let start = 0;
    for (;;) {
      const end = chunk.indexOf('\n', start);
      const part = chunk.slice(start, end < 0 ? undefined : end);
      if (!oversized && line.length + part.length <= 1048576) line += part;
      else { line = ''; oversized = true; }
      if (end < 0) break;
      if (!oversized) decode(line);
      else output('[Evento grande demais para exibir.]');
      line = '';
      oversized = false;
      start = end + 1;
    }
  });
  processHandle.stderr.setEncoding('utf8').on('data', output);
  processHandle.once('error', error => {
    spawnFailed = true;
    output(error.message);
  });
  processHandle.once('close', (code, signal) => {
    closed = true;
    if (!oversized) decode(line);
    const exitCode = spawnFailed ? 125 : code ?? (signal ? 130 : 1);
    events.emit('exit', { exitCode, report: exitCode === 0 ? report : '' });
  });

  function subscribe(event, callback) {
    events.on(event, callback);
    return { dispose: () => events.off(event, callback) };
  }

  return {
    onData: callback => subscribe('data', callback),
    onExit: callback => subscribe('exit', callback),
    onIdentity: callback => subscribe('identity', callback),
    write() {},
    resize() {},
    pause() { processHandle.stdout.pause(); processHandle.stderr.pause(); },
    resume() { processHandle.stdout.resume(); processHandle.stderr.resume(); },
    kill() {
      if (closed || !processHandle.pid || processHandle.exitCode !== null || processHandle.signalCode !== null) return;
      if (!windows) {
        try { process.kill(-processHandle.pid, 'SIGKILL'); } catch (error) {
          if (error.code !== 'ESRCH') throw error;
        }
        return;
      }
      const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
      execFile(taskkill, ['/pid', String(processHandle.pid), '/t', '/f'], { windowsHide: true, timeout: 3000 }, error => {
        if (error && !closed && processHandle.exitCode === null && processHandle.signalCode === null) processHandle.kill();
      });
    },
  };
}

module.exports = { startWorker };
