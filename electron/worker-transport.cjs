const { spawn, execFile } = require('node:child_process');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

function startWorker(command, args, cwd, driver, adapter) {
  const windows = process.platform === 'win32';
  const processHandle = spawn(command, args, {
    cwd,
    stdio: [adapter ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    detached: !windows,
    windowsHide: true,
  });
  const events = new EventEmitter();
  let line = '';
  let oversized = false;
  let report = '';
  let assistantText = '';
  let spawnFailed = false;
  let closed = false;
  let finishing;
  let forceExit;
  let stopping = false;
  const approvals = new Map();
  const output = (value, kind = 'log', final = false) => {
    if (typeof value !== 'string' || !value) return;
    const clean = value.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
    if (!clean) return;
    events.emit('data', clean.replace(/\r?\n/g, '\r\n') + '\r\n');
    if (!(kind === 'assistant' && final && assistantText === clean.trim())) {
      events.emit('activity', { kind, text: clean });
    }
    if (kind === 'assistant') assistantText = clean.trim();
  };
  function publish(event) {
    const update = driver.workerEvent(event);
    if (update?.nativeId) events.emit('identity', update.nativeId);
    if (update?.report) report = update.report.slice(0, 8000);
    for (const part of update?.parts ?? (update ? [update] : [])) output(part.output, part.kind, part.final);
  }
  const io = {
    event: publish,
    output,
    send(value) { if (!stopping && !processHandle.stdin.destroyed) processHandle.stdin.write(JSON.stringify(value) + '\n'); },
    approve(key, preview, reply) {
      if (stopping || finishing !== undefined || approvals.has(key)) return;
      approvals.set(key, { preview: { ...preview, id: randomUUID() }, reply });
      events.emit('approval');
    },
    cancel(key) { if (approvals.delete(key)) events.emit('approval'); },
    finish(code) {
      if (finishing !== undefined || stopping || closed) return;
      finishing = code;
      clearApprovals();
      processHandle.stdin.end();
      forceExit = setTimeout(kill, 3000);
    },
  };
  function clearApprovals() {
    if (!approvals.size) return;
    approvals.clear();
    events.emit('approval');
  }
  function decode(text) {
    if (!text.trim()) return;
    let event;
    try { event = JSON.parse(text); } catch { output(text); return; }
    if (event && typeof event === 'object' && (!adapter || !adapter.receive(event, io))) publish(event);
  }
  if (adapter) {
    processHandle.stdin.on('error', error => { if (!stopping) output(error.message, 'error'); });
    processHandle.once('spawn', () => { if (!stopping) adapter.start(io); });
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
    clearTimeout(forceExit);
    if (!oversized) decode(line);
    clearApprovals();
    const exitCode = spawnFailed ? 125 : finishing ?? (adapter && code === 0 ? 1 : code ?? (signal ? 130 : 1));
    events.emit('exit', { exitCode, report: exitCode === 0 ? report : '' });
  });

  function subscribe(event, callback) {
    events.on(event, callback);
    return { dispose: () => events.off(event, callback) };
  }

  function kill() {
      stopping = true;
      clearApprovals();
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
  }
  return {
    onData: callback => subscribe('data', callback),
    onActivity: callback => subscribe('activity', callback),
    onExit: callback => subscribe('exit', callback),
    onIdentity: callback => subscribe('identity', callback),
    onApproval: callback => subscribe('approval', callback),
    approvals: () => [...approvals.values()].map(entry => entry.preview),
    decide(id, allowed) {
      if (closed || stopping || finishing !== undefined || typeof allowed !== 'boolean') return false;
      for (const [key, entry] of approvals) {
        if (entry.preview.id !== id) continue;
        io.cancel(key);
        entry.reply(allowed);
        return true;
      }
      return false;
    },
    write() {},
    resize() {},
    pause() { if (!adapter) { processHandle.stdout.pause(); processHandle.stderr.pause(); } },
    resume() { processHandle.stdout.resume(); processHandle.stderr.resume(); },
    kill,
  };
}

module.exports = { startWorker };
