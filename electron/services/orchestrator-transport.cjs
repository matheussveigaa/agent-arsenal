const { EventEmitter } = require('node:events');
const { randomUUID } = require('node:crypto');
const { configuredArgs, reportedModel } = require('../providers/models.cjs');
const { accumulateProviderUsage } = require('../providers/usage.cjs');
const { startWorker } = require('./worker-transport.cjs');
const { approvalAdapter } = require('../providers/registry.cjs');
const { openChatMcp, toolText } = require('./chat-mcp.cjs');
const { workflowSummary, stepOutcome, nextWorkflowStep, finishWorkflow, workflowBatch, workflowInput, nextWorkflowBatch } = require('./workflows.cjs');
const { DEFAULT_CAVEMAN_MODE, normalizeCavemanMode, parseCavemanMode } = require('./caveman.cjs');

function startOrchestrator({ command, prefix, cwd, driver, configuration, nativeId, newIdentity, commandApprovals,
  usage = /** @type {any} */ ({}), workflow, saveWorkflow, launchWorkflowChild, loadSkills, launchChatChild,
  cavemanMode: initialCavemanMode = DEFAULT_CAVEMAN_MODE }) {
  const events = new EventEmitter();
  const queue = [];
  let worker;
  const children = new Set();
  const stepSubagents = new Set();
  let waitingSubagents = [];
  const workers = () => [worker, ...children].filter(Boolean);
  const stopWorkers = () => {
    workers().forEach(active => { active.resume(); active.kill(); });
    for (const child of stepSubagents) child.stop?.();
  };
  let running = false;
  let closing = false;
  let paused = false;
  let interrupted = false;
  let changingModel = false;
  let providerChange;
  let autonomous = false;
  let cavemanMode = normalizeCavemanMode(initialCavemanMode, DEFAULT_CAVEMAN_MODE);
  let effective = {};
  const emptyPreview = { drafts: [], tools: [] };
  const mcpName = 'agent_arsenal_' + randomUUID().slice(0, 8);

  function state() {
    return {
      running, queued: queue.length, approvals: workers().flatMap(active => active.approvals()), questions: workers().flatMap(active => active.questions()),
      configuration, effective, changingModel, changingProvider: Boolean(providerChange), autonomous, cavemanMode,
      workflow: workflowSummary(workflow, { waitingSubagents }),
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

  async function runWorkflowChild(run, step, settings) {
    const options = { model: step.models?.[driver.id]?.model ?? settings.model, effort: step.models?.[driver.id]?.effort ?? settings.effort };
    const { prompt, images } = workflowInput(run, step);
    let child;
    /** @type {Promise<any> | undefined} */
    let done;
    try {
      const start = () => {
        if (closing || interrupted) throw new Error('Execução interrompida.');
        const args = configuredArgs(driver.getPromptArgs(prompt, driver.id === 'claude' ? randomUUID() : undefined), driver.id, options);
        const adapter = approvalAdapter(driver.id, { args, cwd, configuration: options, prompt, images });
        child = startWorker(command, [...prefix, ...adapter.args], cwd, driver, adapter, commandApprovals, undefined, () => autonomous);
        children.add(child);
        child.onApproval(() => events.emit('state'));
        child.onLimits((windows, replace) => events.emit('limits', windows, replace));
        done = new Promise(resolve => child.onExit(result => resolve({ step, result, interrupted: closing || interrupted })));
        return child;
      };
      if (launchWorkflowChild) await launchWorkflowChild({ name: `${run.name} · ${step.name}`, message: run.message, driver: driver.id, options, start });
      else start();
      const outcome = await done;
      if (outcome?.result?.report) {
        activity('notice', `${run.name} · ${step.name} · Resultado do subagente`);
        activity('assistant', outcome.result.report);
      }
      return outcome;
    } catch (error) {
      activity('error', `${run.name} · ${step.name} · ${error.message}`);
      return { step, result: { exitCode: 125, report: '' }, interrupted: closing || interrupted };
    } finally {
      children.delete(child);
      events.emit('state');
    }
  }

  async function drain() {
    if (running || closing) return;
    running = true;
    while (queue.length && !closing) {
      const turn = queue.shift();
      const activeWorkflow = turn.workflow;
      const { handoff, start, finish, label, message, source, change, workflowControl, skills, ...input } = turn;
      if (!turn.continuation) interrupted = false;
      events.emit('state');
      let result = { exitCode: 125, report: '' };
      let dispatched = false;
      const batch = activeWorkflow?.pending && workflowBatch(activeWorkflow);
      const mainStep = batch && batch.find(step => step.execution !== 'subagent');
      let childResults = [];
      let mainInterrupted = false;
      const launchedSubagents = [];
      let chatMcp;
      try {
        if (workflowControl === 'cancel') {
          await checkpoint(finishWorkflow(workflow, 'cancelled'));
          workflowNotice(workflow, 'Workflow cancelado');
          continue;
        }
        const settings = change?.configuration ?? configuration;
        const target = change?.target;
        const turnDriver = target?.driver ?? driver;
        if (change && !target && (settings.model === configuration.model || (driver.id === 'antigravity' && !nativeId))) {
          if (settings.model !== configuration.model || settings.effort !== configuration.effort) {
            await change.save(settings, nativeId);
            effective = { model: settings.model === configuration.model ? effective.model : undefined };
            configuration = settings;
          }
          change.resolve();
          continue;
        }
        if (start && await start() === false) continue;
        const { prompt, images } = change && (target || turnDriver.id !== 'antigravity') ? await change.prepare()
          : mainStep ? workflowInput(activeWorkflow, mainStep) : input;
        if (activeWorkflow) {
          await checkpoint({ ...activeWorkflow, status: 'running', uncertain: true });
        }
        if (closing || interrupted) {
          if (activeWorkflow) await checkpoint({ ...activeWorkflow, status: 'interrupted' });
          change?.reject(new Error('Transferência de contexto interrompida.'));
          if (finish) await finish('pending');
          if (closing) break;
          continue;
        }
        if (batch) {
          if (turn.initial) events.emit('activity', { kind: 'user', text: message, images: activeWorkflow.images });
          for (const step of batch) activity('notice', `${activeWorkflow.name} · ${step.name} · ${step.execution === 'subagent' ? 'Subagente iniciado' : 'Etapa iniciada'}`);
          childResults = batch.filter(step => step.execution === 'subagent').map(step => runWorkflowChild(activeWorkflow, step, settings));
        }
        if (!batch || mainStep) {
          const resumeId = change ? undefined : nativeId;
          const freshId = change && turnDriver.id === 'claude' ? randomUUID() : newIdentity;
          const args = resumeId
            ? turnDriver.getResumeArgs({ nativeId: resumeId, background: true, prompt })
            : turnDriver.getPromptArgs(prompt, freshId);
          const baseArgs = handoff || (change && turnDriver.id === 'claude') ? turnDriver.reportOnlyArgs(args) : args;
          const configured = configuredArgs(baseArgs, turnDriver.id, settings);
          if (!handoff && !change && loadSkills && launchChatChild) {
            let launching = false;
            const launched = new Map();
            const activeStep = activeWorkflow && (mainStep ?? activeWorkflow.steps.find(item => item.id === activeWorkflow.stepId));
            const workflowManaged = Boolean(activeStep?.transitions.some(item => item.waitForSubagents));
            chatMcp = await openChatMcp(mcpName, {
              skills: loadSkills,
              async launch(task, signal) {
                if (signal.aborted || closing || interrupted || !worker) return toolText('O turno foi encerrado.', true);
                if (launched.has(task)) return launched.get(task);
                if (launching) return toolText('Aguarde a solicitação de subagente em andamento.', true);
                launching = true;
                try {
                  const allowed = await worker.requestApproval({ title: 'Lançar subagente no Agent Arsenal', detail: task, cwd }, signal);
                  if (!allowed || closing || interrupted || signal.aborted) return toolText('Lançamento não autorizado.', true);
                  const child = await launchChatChild({ driver: turnDriver.id, task, configuration: settings, signal, workflowManaged });
                  if (activeWorkflow && child?.wait) launchedSubagents.push({ id: child.id, task, wait: child.wait, stop: child.stop });
                  const reply = toolText(`Subagente iniciado na árvore da sessão (ID: ${child.id}). O repasse será entregue ao chat quando houver resultado.`);
                  launched.set(task, reply);
                  activity('notice', 'Subagente iniciado · ' + task.slice(0, 300));
                  return reply;
                } finally {
                  launching = false;
                }
              },
            });
            if (closing || interrupted) continue;
          }
          const antigravity = turnDriver.id === 'antigravity';
          const adapter = !handoff && approvalAdapter(turnDriver.id, { args: configured, cwd, configuration: settings,
            nativeId: change && !target && antigravity ? nativeId : resumeId,
            prompt, images, bootstrap: Boolean(change), transfer: Boolean(target),
            mcpServers: antigravity && chatMcp ? [chatMcp.acpServer] : undefined,
            reportOnlyArgs: args => turnDriver.reportOnlyArgs(args) });
          const recorded = usage.total;
          const baseByProvider = usage.byProvider ?? (recorded !== undefined ? { [driver.id]: recorded } : undefined);
          const previousNativeTotal = change ? undefined : usage.nativeTotal;
          const providerArgs = adapter?.args ?? configured;
          const workerArgs = chatMcp && !antigravity ? chatMcp.args(turnDriver.id, providerArgs) : providerArgs;
          worker = startWorker(target?.command ?? command, [...(target?.prefix ?? prefix), ...workerArgs],
            cwd, turnDriver, adapter, commandApprovals, { resumed: Boolean(resumeId), nativeTotal: previousNativeTotal }, () => !target && autonomous);
          dispatched = true;
          if (!change) {
            usage = { total: recorded, nativeTotal: previousNativeTotal, ...(baseByProvider ? { byProvider: baseByProvider } : {}) };
            events.emit('usage', usage);
          }
          let measured;
          worker.onUsage(({ current, nativeTotal }) => {
            const byProvider = current === undefined ? baseByProvider : accumulateProviderUsage(baseByProvider, turnDriver.id, current);
            measured = { current, nativeTotal, total: current === undefined ? recorded : (recorded ?? 0) + current,
              ...(byProvider ? { byProvider } : {}) };
            if (!change) {
              usage = measured;
              events.emit('usage', usage);
            }
          });
          worker.onLimits((windows, replace) => { if (!target) events.emit('limits', windows, replace); });
          events.emit('data', '\r\n' + (change ? '[Transferindo contexto para a nova sessão]' : label) + '\r\n');
          if (activeWorkflow && !batch) {
            if (turn.initial) events.emit('activity', { kind: 'user', text: message, images });
            workflowNotice(activeWorkflow, turn.continuation ? `Início após ${activeWorkflow.event}` : 'Etapa iniciada');
          } else if (!activeWorkflow && !change) {
            events.emit('activity', { kind: handoff ? 'handoff' : 'user', text: message, source, images });
            if (skills?.length) activity('notice', 'Skills aplicadas · ' + skills.map(skill => skill.name).join(', '));
          }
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
            result = await new Promise(resolve => worker.onExit(value => { mainInterrupted = interrupted || closing; resolve(value); }));
          } finally {
            clearTimeout(timeout);
          }
          if (mainStep && result.exitCode === 0 && !mainInterrupted) activity('notice', `${activeWorkflow.name} · ${mainStep.name} · Turno concluído`);
          if (change) {
            if (interrupted || closing) throw new Error('Transferência de contexto interrompida.');
            if (result.exitCode !== 0 || !candidateId || candidateId === nativeId) {
              throw new Error('O provedor não concluiu a transferência para uma nova sessão.');
            }
            const nextUsage = measured ?? { total: recorded, ...(baseByProvider ? { byProvider: baseByProvider } : {}) };
            await change.save(settings, candidateId, nextUsage, candidateModel);
            if (target) {
              ({ driver, command, prefix } = target);
              newIdentity = undefined;
              autonomous = false;
            }
            configuration = settings;
            nativeId = candidateId;
            usage = nextUsage;
            events.emit('usage', usage);
            effective = candidateModel;
            activity('notice', target ? `Provedor alterado para ${driver.displayName}. Contexto transferido.`
              : 'Nova sessão iniciada com ' + (effective.model ?? settings.model ?? 'o modelo padrão do provedor') + '.');
            change.resolve();
          } else if (interrupted) {
            activity('notice', 'Execução interrompida.');
          } else if (result.exitCode !== 0) {
            const message = 'O turno terminou com código de saída ' + result.exitCode + '.';
            events.emit('data', '\r\n[' + message + ']\r\n');
            activity('error', message);
          }
        }
      } catch (error) {
        change?.reject(error);
        events.emit('data', '\r\n[Falha ao iniciar o turno: ' + error.message + ']\r\n');
        activity('error', 'Falha ao iniciar o turno. ' + error.message);
        if (activeWorkflow && !dispatched && !childResults.length) {
          workflow = { ...activeWorkflow, status: 'interrupted', uncertain: activeWorkflow.uncertain,
            event: 'Falha ao salvar ou iniciar a etapa' };
          events.emit('state');
          continue;
        }
      } finally {
        chatMcp?.close();
        worker = undefined;
        events.emit('preview');
        if (change) {
          changingModel = false;
          providerChange = undefined;
          events.emit('state');
        }
      }
      if (activeWorkflow) {
        try {
          const results = await Promise.all(childResults);
          let subagentReports = [];
          let subagentHold;
          if (mainStep && launchedSubagents.length && !mainInterrupted && !closing && !interrupted) {
            const preOutcome = stepOutcome(mainStep, result);
            if (preOutcome.status === 'completed' && preOutcome.transition?.waitForSubagents) {
              for (const child of launchedSubagents) stepSubagents.add(child);
              waitingSubagents = launchedSubagents.map(child => child.task.slice(0, 60));
              events.emit('state');
              activity('notice', `${activeWorkflow.name} · ${mainStep.name} · Aguardando ${launchedSubagents.length} ${launchedSubagents.length === 1 ? 'subagente finalizar' : 'subagentes finalizarem'}`);
              let outcomes = [];
              try {
                outcomes = await Promise.all(launchedSubagents.map(child => child.wait()
                  .catch(error => ({ id: child.id, task: child.task, exitCode: 125, report: '', error: error.message }))));
              } finally {
                for (const child of launchedSubagents) stepSubagents.delete(child);
                waitingSubagents = [];
                events.emit('state');
              }
              for (const item of outcomes) {
                if (item.report?.trim()) {
                  activity('notice', `${activeWorkflow.name} · Subagente concluído · ${item.task.slice(0, 120)}`);
                  activity('assistant', item.report);
                }
              }
              if (closing || interrupted) mainInterrupted = true;
              else if (outcomes.some(item => item.exitCode !== 0)) {
                subagentHold = { status: 'failed', event: 'Subagente falhou ao concluir', uncertain: true };
              } else if (outcomes.some(item => !item.report?.trim())) {
                subagentHold = { status: 'paused', event: 'Subagente finalizou sem deixar feedback', uncertain: true };
              } else {
                subagentReports = outcomes.map(item => ({ name: item.task.slice(0, 120), event: 'Subagente concluído', report: item.report.trim() }));
              }
            }
          }
          if (mainStep) results.unshift({ step: mainStep, result, interrupted: mainInterrupted || (!dispatched && (interrupted || closing)), subagentReports, subagentHold });
          const next = batch ? nextWorkflowBatch(activeWorkflow, results) : nextWorkflowStep(activeWorkflow, result, interrupted || closing, nativeId);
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
  function enqueueChange(next, message) {
    if (closing || changingModel || queue.length >= 32) throw new Error(message);
    changingModel = true;
    providerChange = next.target;
    return new Promise((resolve, reject) => {
      queue.push({ change: { ...next, resolve, reject } });
      if (running) events.emit('state');
      else void drain();
    });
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
      return enqueueChange({ configuration, prepare, save }, 'A troca de modelo está indisponível neste momento.');
    },
    changeProvider(target, prepare, save) {
      return enqueueChange({ configuration: {}, prepare, save, target }, 'A troca de provedor está indisponível neste momento.');
    },
    removeMessage(id) {
      const index = queue.findIndex(turn => !turn.handoff && !turn.change && turn.id === id);
      if (closing || index < 0) return false;
      const [{ message, text, images, skills }] = queue.splice(index, 1);
      events.emit('state');
      return { message: text ?? message, images: images ?? [],
        ...(skills?.length && { skills: skills.map(({ id, scope }) => ({ id, scope })) }) };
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
    getPids: () => workers().map(active => active.pid).filter(pid => Number.isInteger(pid) && pid > 0),
    state,
    setAutonomous(enabled) {
      if (closing) return false;
      const next = Boolean(enabled);
      if (autonomous === next) return true;
      autonomous = next;
      if (autonomous) {
        for (const active of workers()) {
          for (const approval of active.approvals()) {
            active.decide(approval.id, true);
          }
        }
      }
      events.emit('state');
      return true;
    },
    setCavemanMode(mode) {
      if (closing) return false;
      const next = parseCavemanMode(mode);
      if (cavemanMode === next) return true;
      cavemanMode = next;
      events.emit('state');
      return true;
    },
    decide: (id, allowed, remember) => !closing && !interrupted && workers().some(active => active.decide(id, allowed, remember)),
    answer: (id, answers) => !closing && !interrupted && workers().some(active => active.answer(id, answers)),
    interrupt() {
      if (!running || interrupted || closing) return;
      interrupted = true;
      stopWorkers();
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
      stopWorkers();
      if (!running) queueMicrotask(() => events.emit('exit', { exitCode: 0 }));
    },
  };
}

module.exports = { startOrchestrator };
