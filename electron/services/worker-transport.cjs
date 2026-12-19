const { spawn, execFile } = require('node:child_process');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { claudeLimits, trackWorkerUsage } = require('../providers/usage.cjs');

function startWorker(command, args, cwd, driver, adapter, commandApprovals, usageOptions, isAutonomous) {
  const windows = process.platform === 'win32';
  const processHandle = spawn(command, args, {
    cwd,
    stdio: [adapter ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    detached: !windows,
    windowsHide: true,
  });
  const events = new EventEmitter();
  const usage = trackWorkerUsage(driver.id, usageOptions, value => events.emit('usage', value));
  let line = '';
  let oversized = false;
  let report = '';
  let fullReport = '';
  let reportTail = '';
  let assistantText = '';
  let spawnFailed = false;
  let closed = false;
  let finishing;
  let forceExit;
  let exitDrainTimer;
  let killDrainTimer;
  let stopping = false;
  const approvals = new Map();
  const questions = new Map();
  const drafts = new Map();
  const tools = new Map();
  const sanitize = value => value.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
  const output = (value, kind = 'log', final = false, summary, file) => {
    if (typeof value !== 'string' || !value) return;
    const clean = sanitize(file ? value.replace(/\r\n/g, '\n') : value);
    if (!clean) return;
    events.emit('data', clean.replace(/\r?\n/g, '\r\n') + '\r\n');
    if (!(kind === 'assistant' && final && assistantText === clean.trim())) {
      events.emit('activity', { kind, text: clean, ...(summary ? { summary: sanitize(summary).slice(0, 300) } : {}),
        ...(file ? { file: { ...file, path: sanitize(file.path) } } : {}) });
    }
    if (kind === 'assistant') assistantText = clean.trim();
  };
  function publish(event) {
    const update = driver.workerEvent(event);
    if (update?.nativeId) events.emit('identity', update.nativeId);
    if (update?.model || update?.effort) events.emit('model', update.model, update.effort);
    if (update?.report) {
      fullReport = update.report;
      report = update.report.slice(0, 8000);
      reportTail = update.report.slice(-1024);
    }
    for (const part of update?.parts ?? (update ? [update] : [])) output(part.output, part.kind, part.final);
  }
  function acceptAutomatically(preview, reply) {
    reply(true);
    output(`Permissão aprovada automaticamente pelo modo autônomo · ${preview.title}`, 'notice');
  }
  const io = {
    event(event) { usage.event(event); publish(event); },
    output,
    usage: usage.codex,
    limits: (windows, replace = false) => events.emit('limits', windows, replace),
    delta(id, text) {
      if (closed || stopping || typeof text !== 'string' || !text || (drafts.size >= 16 && !drafts.has(id))) return;
      const previous = drafts.get(id) ?? '';
      if (previous.length >= 12000) return;
      drafts.set(id, (previous + sanitize(text)).slice(0, 12000));
      events.emit('preview');
    },
    completeText(id) { if (drafts.delete(id)) events.emit('preview'); },
    tool(id, title) {
      if (closed || stopping || (tools.size >= 32 && !tools.has(id))) return;
      tools.set(id, sanitize(title).slice(0, 300));
      events.emit('preview');
    },
    completeTool(id) { if (tools.delete(id)) events.emit('preview'); },
    question(key, prompts, reply) {
      if (closed || stopping || finishing !== undefined || questions.has(key)) return;
      questions.set(key, { preview: { id: randomUUID(), prompts }, reply });
      events.emit('approval');
    },
    send(value) { if (!stopping && !processHandle.stdin.destroyed) processHandle.stdin.write(JSON.stringify(value) + '\n'); },
    approve(key, preview, reply, shellCommand) {
      if (closed || stopping || finishing !== undefined || approvals.has(key)) return false;
      if (isAutonomous?.()) {
        acceptAutomatically(preview, reply);
        return;
      }
      const canRemember = Boolean(commandApprovals && typeof shellCommand === 'string' && shellCommand.trim());
      if (canRemember && commandApprovals.has(driver.id, shellCommand)) {
        reply(true);
        output('Comando aprovado automaticamente pelo histórico do Agent Arsenal.\n' + shellCommand, 'notice');
        return;
      }
      approvals.set(key, { preview: { ...preview, id: randomUUID(), canRemember }, reply, shellCommand });
      events.emit('approval');
    },
    cancel(key) {
      const removed = approvals.delete(key);
      if (questions.delete(key) || removed) events.emit('approval');
    },
    finish(code) {
      if (finishing !== undefined || stopping || closed) return;
      finishing = code;
      clearApprovals();
      processHandle.stdin.end();
      forceExit = setTimeout(kill, 3000);
    },
  };
  function clearApprovals() {
    if (!approvals.size && !questions.size) return;
    approvals.clear();
    questions.clear();
    events.emit('approval');
  }
  function decode(text) {
    if (!text.trim()) return;
    let event;
    try { event = JSON.parse(text); } catch { output(text); return; }
    if (!event || typeof event !== 'object') return;
    usage.event(event);
    if (driver.id === 'claude' && event.type === 'rate_limit_event') {
      const windows = claudeLimits(event.rate_limit_info);
      if (windows.length) io.limits(windows);
    }
    if (!adapter || !adapter.receive(event, io)) publish(event);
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
  function finalizeClose(code, signal) {
    if (closed) return;
    closed = true;
    clearTimeout(forceExit);
    clearTimeout(exitDrainTimer);
    clearTimeout(killDrainTimer);
    if (!oversized) decode(line);
    const exitCode = spawnFailed ? 125
      : finishing !== undefined ? (finishing !== 0 && code && code !== 0 ? code : finishing)
        : (adapter && code === 0 ? 1 : code ?? (signal ? 130 : 1));
    if (exitCode !== 0 && drafts.size) output([...drafts.values()].join('\n\n'), 'assistant');
    clearApprovals();
    events.emit('exit', { exitCode, report: exitCode === 0 ? report : '', reportTail: exitCode === 0 ? reportTail : '',
      ...(exitCode === 0 && fullReport !== report ? { fullReport } : {}) });
  }
  function destroyStreams() {
    try { processHandle.stdin?.destroy(); } catch {}
    try { processHandle.stdout?.destroy(); } catch {}
    try { processHandle.stderr?.destroy(); } catch {}
  }
  processHandle.once('error', error => {
    spawnFailed = true;
    output(error.message);
    if (!processHandle.pid) queueMicrotask(() => finalizeClose(125, null));
  });
  processHandle.once('exit', (code, signal) => {
    if (closed) return;
    // If a grandchild process inherited stdout/stderr handles (common on Windows),
    // Node's 'close' event may never fire even after the worker process already exited.
    exitDrainTimer = setTimeout(() => {
      if (closed) return;
      destroyStreams();
      finalizeClose(code, signal);
    }, 1500);
    exitDrainTimer.unref?.();
  });
  processHandle.once('close', (code, signal) => finalizeClose(code, signal));

  function subscribe(event, callback) {
    events.on(event, callback);
    return { dispose: () => events.off(event, callback) };
  }

  function kill() {
    stopping = true;
    clearApprovals();
    try { processHandle.stdin?.destroy(); } catch {}
    if (closed) return;
    const alreadyExited = processHandle.exitCode !== null || processHandle.signalCode !== null;
    if (!processHandle.pid || alreadyExited) {
      destroyStreams();
      finalizeClose(processHandle.exitCode ?? 130, processHandle.signalCode);
      return;
    }
    if (!windows) {
      try { process.kill(-processHandle.pid, 'SIGKILL'); } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    } else {
      const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
      execFile(taskkill, ['/pid', String(processHandle.pid), '/t', '/f'], { windowsHide: true, timeout: 3000 }, error => {
        if (error && !closed && processHandle.exitCode === null && processHandle.signalCode === null) processHandle.kill();
      });
    }
    killDrainTimer ??= setTimeout(() => {
      if (closed) return;
      destroyStreams();
      finalizeClose(processHandle.exitCode ?? 130, processHandle.signalCode ?? 'SIGKILL');
    }, 2500);
    killDrainTimer.unref?.();
  }
  return {
    onData: callback => subscribe('data', callback),
    onActivity: callback => subscribe('activity', callback),
    onExit: callback => subscribe('exit', callback),
    onIdentity: callback => subscribe('identity', callback),
    onModel: callback => subscribe('model', callback),
    onUsage: callback => subscribe('usage', callback),
    onLimits: callback => subscribe('limits', callback),
    onApproval: callback => subscribe('approval', callback),
    onPreview: callback => subscribe('preview', callback),
    preview: () => ({ drafts: [...drafts].map(([id, text]) => ({ id, text })),
      tools: [...tools].map(([id, title]) => ({ id, title })) }),
    approvals: () => [...approvals.values()].map(entry => entry.preview),
    requestApproval(preview, signal) {
      if (signal.aborted) return Promise.resolve(false);
      return new Promise(resolve => {
        const key = randomUUID();
        const finish = allowed => {
          signal.removeEventListener('abort', cancel);
          resolve(allowed);
        };
        const cancel = () => {
          io.cancel(key);
          finish(false);
        };
        signal.addEventListener('abort', cancel, { once: true });
        if (io.approve(key, preview, finish) === false) finish(false);
      });
    },
    questions: () => [...questions.values()].map(entry => entry.preview),
    answer(id, answers) {
      if (closed || stopping || finishing !== undefined) return false;
      for (const [key, entry] of questions) {
        if (entry.preview.id !== id) continue;
        if (answers !== null && (!Array.isArray(answers) || answers.length !== entry.preview.prompts.length
          || !entry.preview.prompts.every(({ options, multiple, custom }, index) => {
            const selection = answers[index];
            return Array.isArray(selection) && selection.length >= 1 && selection.length <= (multiple ? options.length + 1 : 1)
              && new Set(selection).size === selection.length && selection.every(value => typeof value === 'string'
                && value.trim() && value.length <= 2000 && (custom || options.some(option => option.label === value)));
          }))) return false;
        io.cancel(key);
        entry.reply(answers);
        return true;
      }
      return false;
    },
    decide(id, allowed, remember = false) {
      if (closed || stopping || finishing !== undefined || typeof allowed !== 'boolean') return false;
      for (const [key, entry] of approvals) {
        if (entry.preview.id !== id) continue;
        if (remember) {
          if (!allowed || !entry.preview.canRemember) return false;
          try { commandApprovals.remember(driver.id, entry.shellCommand); }
          catch { throw new Error('Não foi possível salvar a aprovação no histórico do Agent Arsenal.'); }
        }
        const automatic = allowed && !remember && isAutonomous?.();
        io.cancel(key);
        if (automatic) acceptAutomatically(entry.preview, entry.reply);
        else entry.reply(allowed);
        if (remember) output('Comando permitido e salvo no histórico do Agent Arsenal.\n' + entry.shellCommand, 'notice');
        return true;
      }
      return false;
    },
    write() {},
    resize() {},
    get pid() { return closed ? undefined : processHandle.pid; },
    pause() { if (!adapter) { processHandle.stdout.pause(); processHandle.stderr.pause(); } },
    resume() { processHandle.stdout.resume(); processHandle.stderr.resume(); },
    kill,
  };
}

module.exports = { startWorker };
