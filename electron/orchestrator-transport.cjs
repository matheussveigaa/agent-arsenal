const { EventEmitter } = require('node:events');
const { randomUUID } = require('node:crypto');
const { configuredArgs, reportedModel } = require('./models.cjs');
const { startWorker } = require('./worker-transport.cjs');
const { approvalAdapter } = require('./approval-adapters.cjs');
const { workflowSummary, nextWorkflowStep, finishWorkflow } = require('./workflows.cjs');

function startOrchestrator({ command, prefix, cwd, driver, configuration, nativeId, newIdentity, commandApprovals,
  usage = {}, workflow, saveWorkflow }) {
  const events = new EventEmitter();
  const queue = [];
  let worker;
  let running = false;
  let closing = false;
  let paused = false;
  let interrupted = false;
  let changingModel = false;
  let effective = {};
  const emptyPreview = { drafts: [], tools: [] };

  function state() {
    return {
      running, queued: queue.length, approvals: worker?.approvals() ?? [], questions: worker?.questions() ?? [],
      configuration, effective, changingModel, workflow: workflowSummary(workflow),
      pendingMessages: queue.filter(turn => !turn.handoff && !turn.change && !turn.workflow && !turn.workflowControl).map(({ id, message, images }) =>
        ({ id, message, ...(images?.length ? { imageCount: images.length } : {}) })),
    };
  }
  function activity(kind, text) { events.emit('activity', { kind, text }); }

  async function checkpoint(next) {
    await saveWorkflow(next);
    workflow = next;
    events.emit('state');
  }

  function workflowNotice(run, text) {
    const { name, step } = workflowSummary(run);
    activity('notice', `${name} · ${step} · ${text}`);
  }

  async function drain() {
    if (running || closing) return;
    running = true;
    while (queue.length && !closing) {
      const turn = queue.shift();
      const activeWorkflow = turn.workflow;
      const { handoff, start, finish, label, message, source, change, workflowControl, ...input } = turn;
      if (!turn.continuation) interrupted = false;
      events.emit('state');
      let result = { exitCode: 125, report: '' };
      let dispatched = false;
      try {
        if (workflowControl === 'cancel') {
          await checkpoint(finishWorkflow(workflow, 'cancelled'));
          workflowNotice(workflow, 'Workflow cancelado');
          continue;
        }
        const settings = change?.configuration ?? configuration;
        if (change && settings.model === configuration.model) {
          if (settings.effort !== configuration.effort) {
            await change.save(settings, nativeId);
            configuration = settings;
            effective = { model: effective.model };
          }
          change.resolve();
          continue;
        }
        if (start && await start() === false) continue;
        const { prompt, images } = change ? await change.prepare() : input;
        if (activeWorkflow) {
          await checkpoint({ ...activeWorkflow, status: 'running', uncertain: true });
        }
        if (closing || interrupted) {
          if (activeWorkflow) await checkpoint({ ...activeWorkflow, status: 'interrupted', uncertain: false });
          change?.reject(new Error('Troca de modelo interrompida.'));
          if (finish) await finish('pending');
          if (closing) break;
          continue;
        }
        const resumeId = change ? undefined : nativeId;
        const freshId = change && driver.id === 'claude' ? randomUUID() : newIdentity;
        const args = resumeId
          ? driver.getResumeArgs({ nativeId: resumeId, background: true, prompt })
          : driver.getPromptArgs(prompt, freshId);
        const baseArgs = handoff || (change && driver.id === 'claude') ? driver.reportOnlyArgs(args) : args;
        const configured = configuredArgs(baseArgs, driver.id, settings);
        const adapter = !handoff && approvalAdapter(driver.id, { args: configured, cwd, configuration: settings,
          nativeId: resumeId, prompt, images, bootstrap: Boolean(change), reportOnlyArgs: args => driver.reportOnlyArgs(args) });
        const recorded = usage.total;
        const previousNativeTotal = change ? undefined : usage.nativeTotal;
        worker = startWorker(command, [...prefix, ...(adapter ? adapter.args : configured)], cwd, driver, adapter, commandApprovals,
          { resumed: Boolean(resumeId), nativeTotal: previousNativeTotal });
        dispatched = true;
        if (!change) {
          usage = { total: recorded, nativeTotal: previousNativeTotal };
          events.emit('usage', usage);
        }
        let measured;
        worker.onUsage(({ current, nativeTotal }) => {
          measured = { current, nativeTotal, total: current === undefined ? recorded : (recorded ?? 0) + current };
          if (!change) {
            usage = measured;
            events.emit('usage', usage);
          }
        });
        worker.onLimits((windows, replace) => events.emit('limits', windows, replace));
        events.emit('data', '\r\n' + (change ? '[Transferindo contexto para a nova sessão]' : label) + '\r\n');
        if (activeWorkflow) {
          if (turn.initial) events.emit('activity', { kind: 'user', text: message, images });
          workflowNotice(activeWorkflow, turn.continuation ? `Início após ${activeWorkflow.event}` : 'Etapa iniciada');
        } else if (!change) events.emit('activity', { kind: handoff ? 'handoff' : 'user', text: message, source, images });
        worker.onData(data => events.emit('data', data));
        worker.onActivity(part => { if (!change || part.kind === 'error') events.emit('activity', part); });
        worker.onApproval(() => events.emit('state'));
        if (!change) worker.onPreview(() => events.emit('preview'));
        let candidateId;
        let candidateModel = {};
        worker.onIdentity(id => {
          if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) return;
          if (change) { candidateId = id; return; }
          nativeId = id;
          events.emit('identity', id);
        });
        worker.onModel((model, effort) => {
          const observed = reportedModel(model, effort);
          if (change) candidateModel = observed;
          else {
            effective = { model: observed.model ?? effective.model, effort: observed.effort ?? effective.effort };
            events.emit('state');
          }
        });
        if (paused) worker.pause();
        let timeout;
        try {
          if (change) timeout = setTimeout(() => worker.kill(), 120000);
          result = await new Promise(resolve => worker.onExit(resolve));
        } finally {
          clearTimeout(timeout);
        }
        if (change) {
          if (interrupted || closing) throw new Error('Troca de modelo interrompida.');
          if (result.exitCode !== 0 || !candidateId || candidateId === nativeId) {
            throw new Error('O provedor não concluiu a transferência para uma nova sessão.');
          }
          await change.save(settings, candidateId);
          configuration = settings;
          nativeId = candidateId;
          usage = measured ?? { total: recorded };
          events.emit('usage', usage);
          effective = candidateModel;
          activity('notice', 'Nova sessão iniciada com ' + (effective.model ?? settings.model ?? 'o modelo padrão do provedor') + '.');
          change.resolve();
        } else if (interrupted) {
          activity('notice', 'Execução interrompida.');
        } else if (result.exitCode !== 0) {
          const message = 'O turno terminou com código de saída ' + result.exitCode + '.';
          events.emit('data', '\r\n[' + message + ']\r\n');
          activity('error', message);
        }
      } catch (error) {
        change?.reject(error);
        events.emit('data', '\r\n[Falha ao iniciar o turno: ' + error.message + ']\r\n');
        activity('error', 'Falha ao iniciar o turno. ' + error.message);
        if (activeWorkflow && !dispatched) {
          workflow = { ...activeWorkflow, status: 'interrupted', uncertain: activeWorkflow.uncertain,
            event: 'Falha ao salvar ou iniciar a etapa' };
          events.emit('state');
          continue;
        }
      } finally {
        worker = undefined;
        events.emit('preview');
        if (change) {
          changingModel = false;
          events.emit('state');
        }
      }
      if (activeWorkflow) {
        try {
          const next = nextWorkflowStep(activeWorkflow, result, interrupted || closing, nativeId);
          await checkpoint(next);
          workflowNotice(activeWorkflow, next.status === 'interrupted' ? 'Etapa interrompida' : next.event);
          if (next.status === 'ready') {
            if (closing || interrupted) await checkpoint({ ...next, status: 'interrupted' });
            else queue.unshift(workflowTurn(next, { continuation: true }));
          }
        } catch (error) {
          workflow = { ...activeWorkflow, status: 'interrupted', uncertain: true, event: 'Falha ao salvar o resultado' };
          events.emit('state');
          activity('error', 'Falha ao salvar o resultado do workflow. ' + error.message);
        }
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
  const canRunWorkflow = () => !running && !closing && !queue.length;
  const unfinishedWorkflow = () => workflow && ['paused', 'failed', 'interrupted'].includes(workflow.status);
  function workflowTurn(run, flags = {}) {
    const step = run.steps.find(item => item.id === run.stepId);
    return { ...flags, workflow: run, prompt: step.prompt, message: run.message,
      images: run.position === 1 ? run.images : [], label: `[${run.name} · ${step.name}]` };
  }
  return {
    startWorkflow(run) {
      if (!canRunWorkflow()) throw new Error('Aguarde o chat ficar livre para iniciar o workflow.');
      if (unfinishedWorkflow()) throw new Error('Retome ou cancele o workflow anterior antes de iniciar outro.');
      queue.push(workflowTurn(run, { initial: true }));
      void drain();
    },
    controlWorkflow(id, action, confirmed) {
      if (!canRunWorkflow() || !unfinishedWorkflow() || workflow.id !== id) throw new Error('Este workflow não pode ser retomado ou cancelado agora.');
      if (action === 'resume') {
        if (workflow.uncertain && confirmed !== true) throw new Error('Confirme a repetição da etapa com resultado incerto.');
        queue.push(workflowTurn(workflow));
      } else if (action === 'cancel') queue.push({ workflowControl: 'cancel' });
      else throw new Error('Ação inválida para o workflow.');
      void drain();
    },
    push(turn) {
      if (closing || queue.length >= 32) return false;
      queue.push({ ...turn, id: randomUUID() });
      if (running) events.emit('state');
      else void drain();
      return true;
    },
    changeModel(configuration, prepare, save) {
      if (closing || changingModel || queue.length >= 32) throw new Error('A troca de modelo está indisponível neste momento.');
      changingModel = true;
      return new Promise((resolve, reject) => {
        queue.push({ change: { configuration, prepare, save, resolve, reject } });
        if (running) events.emit('state');
        else void drain();
      });
    },
    removeMessage(id) {
      const index = queue.findIndex(turn => !turn.handoff && !turn.change && turn.id === id);
      if (closing || index < 0) return false;
      const [{ message, text, images }] = queue.splice(index, 1);
      events.emit('state');
      return { message: text ?? message, images: images ?? [] };
    },
    onData: callback => subscribe('data', callback),
    onExit: callback => subscribe('exit', callback),
    onIdentity: callback => subscribe('identity', callback),
    onActivity: callback => subscribe('activity', callback),
    onUsage: callback => subscribe('usage', callback),
    onLimits: callback => subscribe('limits', callback),
    onState: callback => subscribe('state', callback),
    onPreview: callback => subscribe('preview', callback),
    preview: () => worker?.preview() ?? emptyPreview,
    state,
    decide: (id, allowed, remember) => !closing && !interrupted && worker?.decide(id, allowed, remember),
    answer: (id, answers) => !closing && !interrupted && worker?.answer(id, answers),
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
      for (const turn of queue) turn.change?.reject(new Error('A sessão foi encerrada.'));
      queue.length = 0;
      if (worker) { worker.resume(); worker.kill(); }
      else if (!running) queueMicrotask(() => events.emit('exit', { exitCode: 0 }));
    },
  };
}

module.exports = { startOrchestrator };
