const { EventEmitter } = require('node:events');
const { randomUUID } = require('node:crypto');
const { configuredArgs, reportedModel, lightweightRole, remainingQuota, subagentOptions, explicitSubagentOptions } = require('../providers/models.cjs');
const { accumulateProviderUsage, conversationTokenTotals } = require('../providers/usage.cjs');
const { startWorker } = require('./worker-transport.cjs');
const { approvalAdapter } = require('../providers/registry.cjs');
const { snapshotOpenSpecChanges } = require('./plan-review.cjs');
const { openChatMcp, toolText, toolData } = require('./chat-mcp.cjs');
const { extractOrchestratorContext, workflowSummary, stepOutcome, nextWorkflowStep, finishWorkflow, workflowBatch, workflowInput, nextWorkflowBatch, hasWorkflowLoop, stopWorkflowLoop, resolvePlanReviewWorkflowStep, requestPlanRevisionWorkflowStep } = require('./workflows.cjs');
const { DEFAULT_CAVEMAN_MODE, normalizeCavemanMode, parseCavemanMode } = require('./caveman.cjs');
const { subagentScopePrompt } = require('./subagent-scheduler.cjs');

const LOOP_DELAY_FINE_SECONDS = 5;
const LOOP_DELAY_COARSE_STEP = 5;

function startOrchestrator({ command, prefix, cwd, driver, configuration, nativeId, newIdentity, commandApprovals,
  usage = /** @type {any} */ ({}), workflow, saveWorkflow, launchWorkflowChild, loadSkills, launchChatChild,
  cronActions, onPlanReviewReady, loadModels = undefined, chatProviders = { [driver.id]: driver },
  listChatChildren = undefined, readChatChild = undefined, cancelChatChild = undefined, resumeChatChild = undefined,
  listContextSessions = undefined, closeContextSession = undefined, inspectSubagentQueue = undefined,
  onQueueDrain = undefined, onAutonomousChange = undefined, notifyQueuedSubagentFailure = undefined,
  getLimits = () => [], saveTaskUsage = undefined, prepareWorkflowPrompt = undefined,
  resolveProviderInvocation = undefined,
  persistHandoff = async () => {}, checkpoints = undefined,
  cavemanMode: initialCavemanMode = DEFAULT_CAVEMAN_MODE }) {
  const events = new EventEmitter();
  const queue = [];
  let worker;
  const children = new Set();
  const subagentApprovals = new Map();
  const stepSubagents = new Set();
  const priorTurns = [];
  let turnAbort;
  let waitingSubagents = [];
  let waitingLoopDelay = 0;
  let loopDelayCancel;
  let workflowCancelRequested = false;
  let workflowStopLoopRequested = false;
  const workers = () => [worker, ...children].filter(Boolean);
  const approvalWorkers = () => [...workers(), ...subagentApprovals.keys()];
  function declinePending(active) {
    for (const approval of active.approvals()) active.decide(approval.id, false);
    for (const question of active.questions()) active.answer(question.id, null);
  }
  const stopWorkers = () => {
    turnAbort?.abort(new Error('Execução interrompida.'));
    loopDelayCancel?.('interrupted');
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
  const queuedChatChildren = new Map();
  const queuedControllers = new Map();
  const failedChatChildren = new Map();
  const catalogProbes = new Map();

  function chatModelCatalog(provider, binary = undefined) {
    let probe = catalogProbes.get(provider);
    if (!probe || (binary && probe.binary !== binary) || probe.expires <= Date.now()) {
      probe = { binary, expires: Date.now() + 300000,
        result: Promise.resolve().then(() => loadModels?.(provider, binary)).then(models => {
          if (!models?.length) probe.expires = Date.now() + 15000;
          return models ?? [];
        }).catch(() => {
          probe.expires = Date.now() + 15000;
          return [];
        }) };
      catalogProbes.set(provider, probe);
    }
    return probe.result;
  }

  async function childSettings(provider, inherited, explicit, role, limits = getLimits(), binary = undefined) {
    if ((!explicit?.model && (role === 'explore' || role === 'test')) || remainingQuota(limits) <= 40) {
      return subagentOptions(inherited, explicit, await chatModelCatalog(provider, binary), role, limits);
    }
    return subagentOptions(inherited, explicit, [], role, limits);
  }

  async function availableChatProvider(provider) {
    const binary = await provider.detectBinaryPath().catch(() => null);
    if (!binary) catalogProbes.delete(provider);
    return binary;
  }

  function mergeQueueMetadata(entry, queueState) {
    if (!entry || entry.status !== 'queued' || !queueState?.pending?.length) return entry;
    const match = queueState.pending.find(item => item.id === entry.id);
    if (!match) return entry;
    return {
      ...entry,
      queuePosition: match.position,
      waitReason: match.waitReason,
      blockedBy: match.blockedBy,
    };
  }

  async function listSubagents(id, offset, statusFilter = 'all') {
    const saved = await listChatChildren?.() ?? [];
    const queueState = inspectSubagentQueue?.();
    const byId = new Map([...failedChatChildren, ...queuedChatChildren]);
    for (const child of saved) byId.set(child.id, child);
    const scheduler = queueState
      ? { limit: queueState.limit, activeCount: queueState.activeCount, pendingCount: queueState.pendingCount }
      : undefined;
    if (id) {
      const child = mergeQueueMetadata(byId.get(id), queueState);
      return child
        ? toolData({ subagents: [child], ...(scheduler ? { scheduler } : {}) })
        : toolText('Subagente não encontrado neste chat.', true);
    }
    let ordered = [...byId.values()]
      .map(item => mergeQueueMetadata(item, queueState))
      .sort((a, b) => Number(b.status === 'queued') - Number(a.status === 'queued')
        || b.startedAt.localeCompare(a.startedAt));
    if (statusFilter === 'active') {
      ordered = ordered.filter(item => ['queued', 'running', 'waiting_approval'].includes(item.status));
    } else if (statusFilter && statusFilter !== 'all') {
      ordered = ordered.filter(item => item.status === statusFilter);
    }
    const end = offset + 25;
    return toolData({
      subagents: ordered.slice(offset, end),
      nextOffset: end < ordered.length ? end : null,
      ...(scheduler ? { scheduler } : {}),
    });
  }

  async function readSubagent(id, { offset = 0, limit = 4000 } = {}) {
    const queueState = inspectSubagentQueue?.();
    const queued = queuedChatChildren.get(id);
    if (queued) {
      const enriched = mergeQueueMetadata(queued, queueState);
      return toolData({
        ...enriched,
        report: '',
        reportLength: 0,
        nextOffset: null,
        ...(queueState ? { scheduler: { limit: queueState.limit, activeCount: queueState.activeCount, pendingCount: queueState.pendingCount } } : {}),
      });
    }
    const saved = await readChatChild?.(id, { offset, limit });
    if (saved) {
      return toolData({
        ...saved,
        ...(queueState ? { scheduler: { limit: queueState.limit, activeCount: queueState.activeCount, pendingCount: queueState.pendingCount } } : {}),
      });
    }
    const failed = failedChatChildren.get(id);
    if (failed) {
      return toolData({ ...failed, report: failed.error ?? '', reportLength: (failed.error ?? '').length, nextOffset: null });
    }
    return toolText('Subagente não encontrado neste chat.', true);
  }

  function formatWaitDetail(waitInfo) {
    if (!waitInfo) return 'aguardando vaga ou liberação do escopo';
    if (waitInfo.waitReason === 'slot_limit') return `aguardando vaga na fila (posição ${waitInfo.position || 1})`;
    if (waitInfo.waitReason === 'scope_conflict') {
      const blockers = (waitInfo.blockedBy ?? []).map(item => item.task || item.id).filter(Boolean).slice(0, 2);
      return blockers.length
        ? `aguardando liberação do escopo (${blockers.join(', ')})`
        : 'aguardando liberação do escopo';
    }
    return 'aguardando vaga ou liberação do escopo';
  }

  function startChatChild(child, signal, onStarted, canQueue) {
    const { id, task, driver: provider, configuration: { model, effort }, modelSource, effortSource, scope, isolateWorktree } = child;
    const details = { id, task: task.slice(0, 500), provider, model: model ?? null, effort: effort ?? null,
      modelSource, effortSource, ...(scope ? { scope } : {}), ...(isolateWorktree ? { isolateWorktree: true } : {}),
      startedAt: new Date().toISOString() };
    const queued = { ...details, status: 'queued' };
    const launchAbort = new AbortController();
    queuedControllers.set(id, launchAbort);
    const cancel = () => launchAbort.abort(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
    const detach = () => signal.removeEventListener('abort', cancel);
    const describe = (message, info) => toolData(info, `${message} (ID: ${info.id}). ${child.preview}\nO repasse será entregue ao chat quando houver resultado.`);
    let replyQueued;
    let resolvedSession;
    const waiting = new Promise(resolve => { replyQueued = resolve; });
    const started = Promise.resolve().then(() => launchChatChild({ ...child, signal: launchAbort.signal, onWait(waitInfo) {
      const enriched = {
        ...queued,
        ...(waitInfo?.position ? { queuePosition: waitInfo.position } : {}),
        ...(waitInfo?.waitReason ? { waitReason: waitInfo.waitReason } : {}),
        ...(waitInfo?.blockedBy?.length ? { blockedBy: waitInfo.blockedBy } : {}),
      };
      queuedChatChildren.set(id, enriched);
      activity('notice', `Subagente ${formatWaitDetail(waitInfo)} · ${task.slice(0, 300)}`);
      if (canQueue && !launchAbort.signal.aborted) {
        replyQueued(describe('Subagente na fila', enriched));
      }
    } })).then(session => {
      resolvedSession = session;
      onStarted(session);
      activity('notice', 'Subagente iniciado · ' + task.slice(0, 300));
      return describe('Subagente iniciado', { ...details, id: session.id, status: 'running' });
    }).catch(error => {
      const wasQueued = queuedChatChildren.has(id);
      const wasCancelled = launchAbort.signal.aborted;
      if (wasQueued) {
        failedChatChildren.set(id, { ...details, status: wasCancelled ? 'interrupted' : 'failed', error: error.message });
        if (failedChatChildren.size > 25) failedChatChildren.delete(failedChatChildren.keys().next().value);
        if (canQueue && !wasCancelled) {
          activity('error', 'Falha ao iniciar subagente da fila. ' + error.message);
          notifyQueuedSubagentFailure?.({ id, task, provider, error: error.message });
        }
      }
      return toolText(error.message, true);
    }).finally(() => {
      detach();
      queuedChatChildren.delete(id);
      queuedControllers.delete(id);
    });
    if (canQueue) {
      // Allow callers (e.g. activeWorkflow waitForSubagents) to track and stop even while queued.
      onStarted({
        id,
        queuedHandle: true,
        wait: async () => {
          await started;
          if (resolvedSession?.wait) return resolvedSession.wait();
          return { id, task, exitCode: launchAbort.signal.aborted ? 130 : 125, report: '' };
        },
        stop: () => {
          if (resolvedSession?.stop) return resolvedSession.stop();
          launchAbort.abort(new Error('Subagente cancelado na fila.'));
        },
      });
    }
    return canQueue ? Promise.race([started, waiting]).then(result => {
      detach();
      return result;
    }) : started;
  }

  function state() {
    return {
      running, queued: queue.length,
      approvals: approvalWorkers().flatMap(active => active.approvals().map(approval => {
        const source = subagentApprovals.get(active);
        return source ? { ...approval, title: approval.title + ' · ' + source } : approval;
      })),
      questions: approvalWorkers().flatMap(active => active.questions()),
      configuration, effective, changingModel, changingProvider: Boolean(providerChange), autonomous, cavemanMode,
      workflow: workflowSummary(workflow, { waitingSubagents, waitingLoopDelay }),
      pendingMessages: queue.filter(turn => !turn.handoff && !turn.change && !turn.workflow && !turn.workflowControl).map(({ id, message, images }) =>
        ({ id, message, ...(images?.length ? { imageCount: images.length } : {}) })),
    };
  }
  function activity(kind, text) { events.emit('activity', { kind, text }); }

  async function recordTask(sample) {
    if (!saveTaskUsage) return;
    await Promise.resolve().then(() => saveTaskUsage({ ...sample, at: new Date().toISOString() }))
      .catch(error => console.warn('Task usage:', error.message));
  }

  async function checkpoint(next) {
    await saveWorkflow(next);
    workflow = next;
    events.emit('state');
  }

  function workflowNotice(run, text) {
    const { name, step } = workflowSummary(run);
    activity('notice', `${name} · ${step} · ${text}`);
  }

  function waitLoopDelay(seconds, run) {
    return new Promise(resolve => {
      let remaining = seconds;
      waitingLoopDelay = remaining;
      events.emit('state');
      workflowNotice(run, `Aguardando ${seconds}s para próxima rodada`);
      let settled = false;
      const done = reason => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearInterval(ticker);
        waitingLoopDelay = 0;
        loopDelayCancel = undefined;
        events.emit('state');
        resolve(reason);
      };
      const ticker = setInterval(() => {
        remaining = Math.max(0, remaining - 1);
        waitingLoopDelay = remaining;
        // A contagem só precisa de precisão por segundo no fim; antes disso, a cada 5s evita rajadas de eventos.
        if (remaining <= LOOP_DELAY_FINE_SECONDS || remaining % LOOP_DELAY_COARSE_STEP === 0) events.emit('state');
      }, 1000);
      const timer = setTimeout(() => done('done'), seconds * 1000);
      loopDelayCancel = done;
    });
  }

  async function resolveStepProvider(step) {
    const preferred = step?.preferredProvider;
    if (!preferred || preferred === driver.id) {
      return { driver, command, prefix, crossProvider: false };
    }
    const resolved = typeof resolveProviderInvocation === 'function'
      ? await resolveProviderInvocation(preferred).catch(() => null)
      : null;
    if (resolved?.driver && resolved?.command) {
      return {
        driver: resolved.driver,
        command: resolved.command,
        prefix: resolved.prefix ?? [],
        crossProvider: resolved.driver.id !== driver.id,
      };
    }
    const preferredName = chatProviders?.[preferred]?.displayName || preferred;
    activity('notice', `Provedor preferido "${preferredName}" indisponível para "${step.name}". Executando com ${driver.displayName} (fallback).`);
    return { driver, command, prefix, crossProvider: false, fallbackFrom: preferred };
  }

  async function runWorkflowChild(run, step, settings, signal) {
    const stepProvider = await resolveStepProvider(step);
    const { driver: stepDriver, command: stepCommand, prefix: stepPrefix, crossProvider, fallbackFrom } = stepProvider;
    const inherited = crossProvider ? {} : settings;
    const limits = crossProvider ? [] : getLimits();
    const options = await childSettings(stepDriver, inherited, step.models?.[stepDriver.id], lightweightRole(step.routingTask ?? step.name), limits);
    const input = workflowInput(run, step);
    const { images } = input;
    const prompt = [subagentScopePrompt(step.subagentScope), input.prompt].filter(Boolean).join('\n\n');
    let child;
    /** @type {Promise<any> | undefined} */
    let done;
    try {
      const start = (cwdOverride) => {
        if (closing || interrupted) throw new Error('Execução interrompida.');
        const effectiveCwd = cwdOverride || cwd;
        const args = configuredArgs(stepDriver.getPromptArgs(prompt, stepDriver.id === 'claude' ? randomUUID() : undefined), stepDriver.id, options);
        const adapter = approvalAdapter(stepDriver.id, { args, cwd: effectiveCwd, configuration: options, prompt, images });
        child = startWorker(stepCommand, [...stepPrefix, ...(adapter?.args ?? args)], effectiveCwd, stepDriver, adapter, commandApprovals, undefined, () => autonomous);
        const rawOnUsage = child.onUsage;
        const pendingUsage = [];
        let usageSubscribed = false;
        const preUsageSub = rawOnUsage(value => {
          if (!usageSubscribed) pendingUsage.push(value);
        });
        child.onUsage = callback => {
          usageSubscribed = true;
          preUsageSub.dispose();
          const subscription = rawOnUsage(callback);
          for (const value of pendingUsage.splice(0)) callback(value);
          return subscription;
        };
        children.add(child);
        child.onApproval(() => events.emit('state'));
        child.onLimits((windows, replace) => events.emit('limits', windows, replace));
        done = new Promise(resolve => child.onExit(result => {
          preUsageSub.dispose();
          pendingUsage.length = 0;
          resolve({
            step,
            result,
            interrupted: closing || interrupted,
            provider: stepDriver.id,
            ...(fallbackFrom ? { fallbackFrom } : {}),
          });
        }));
        return child;
      };
      const launched = launchWorkflowChild ? await launchWorkflowChild({ name: `${run.name} · ${step.name}`, message: run.message,
        driver: stepDriver.id, options, taskId: run.id, step: step.id, iteration: run.iteration, role: lightweightRole(step.routingTask ?? step.name),
        scope: step.subagentScope, signal, onWait: () => workflowNotice(run, `${step.name} aguarda vaga ou liberação do escopo`),
        isolateWorktree: Boolean(step.isolateWorktree), start }) : undefined;
      if (!launchWorkflowChild) start();
      const outcome = await done;
      if (outcome?.result?.report) {
        outcome.result.reportPath = await launched?.reportPath?.();
        activity('notice', `${run.name} · ${step.name} · Resultado do subagente`);
        activity('assistant', outcome.result.report);
      }
      return outcome;
    } catch (error) {
      activity('error', `${run.name} · ${step.name} · ${error.message}`);
      return {
        step,
        result: { exitCode: 125, report: '' },
        interrupted: closing || interrupted,
        provider: stepDriver.id,
        ...(fallbackFrom ? { fallbackFrom } : {}),
      };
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
      turnAbort = new AbortController();
      let activeWorkflow = turn.workflow;
      const { handoff, start, finish, label, message, source, change, workflowControl, skills, preparePrompt, ...input } = turn;
      if (!turn.continuation) interrupted = false;
      events.emit('state');
      let result = { exitCode: 125, report: '' };
      let dispatched = false;
      let failed = false;
      const batch = activeWorkflow?.pending && workflowBatch(activeWorkflow);
      const mainStep = batch && batch.find(step => step.execution !== 'subagent');
      let childResults = [];
      let mainInterrupted = false;
      const launchedSubagents = [];
      let chatMcp;
      let beforeCheckpoint;
      let turnLabel = '';
      let checkpointFinalized = false;
      const finalizeTurnCheckpoint = async ({ exitCode, interrupted: wasInterrupted, failed: wasFailed }) => {
        if (checkpointFinalized || change || !checkpoints?.afterTurn) return;
        if (!beforeCheckpoint && !dispatched && !childResults.length) return;
        checkpointFinalized = true;
        const afterCheckpoint = await checkpoints.afterTurn({
          turnId: turn.id,
          beforeCheckpointId: beforeCheckpoint?.id,
          label: turnLabel,
          exitCode,
          interrupted: wasInterrupted,
          failed: wasFailed,
        }).catch(error => {
          activity('error', 'Falha ao registrar checkpoint pós-turno. ' + error.message);
          return undefined;
        });
        if (afterCheckpoint) {
          events.emit('checkpoint', {
            phase: 'after',
            checkpoint: afterCheckpoint,
            turnId: turn.id,
            beforeCheckpointId: beforeCheckpoint?.id,
            exitCode,
            interrupted: wasInterrupted,
            failed: wasFailed,
          });
        }
      };
      /** @type {{ driver: any, command: string, prefix: string[], crossProvider: boolean, fallbackFrom?: string }} */
      let stepProvider = { driver, command, prefix, crossProvider: false };
      try {
        if (workflowControl === 'cancel') {
          workflowCancelRequested = false;
          workflowStopLoopRequested = false;
          await checkpoint(finishWorkflow(workflow, 'cancelled'));
          workflowNotice(workflow, 'Workflow cancelado');
          continue;
        }
        if (workflowControl === 'stop-loop') {
          workflowStopLoopRequested = false;
          const stopped = stopWorkflowLoop(workflow);
          if (stopped) {
            await checkpoint(stopped);
            workflowNotice(workflow, stopped.event || 'Loop encerrado pelo usuário');
            if (stopped.status === 'ready') queue.unshift(workflowTurn(stopped, { continuation: true }));
          }
          continue;
        }
        if (workflowControl === 'plan-review') {
          const { planReviewAction, report = '', revisionPrompt = '', firstOpenSpec } = turn;
          if (planReviewAction === 'approve') {
            const next = resolvePlanReviewWorkflowStep(workflow, { report, nativeId, firstOpenSpec });
            await checkpoint(next);
            workflowNotice(workflow, 'Plano aprovado');
            if (next.status === 'ready') queue.unshift(workflowTurn(next, { continuation: true }));
          } else if (planReviewAction === 'revise') {
            const next = requestPlanRevisionWorkflowStep(workflow, { revisionPrompt });
            await checkpoint(next);
            workflowNotice(workflow, 'Ajustes solicitados no plano');
            queue.unshift(workflowTurn(next, { continuation: true }));
          } else if (planReviewAction === 'cancel') {
            await checkpoint(finishWorkflow(workflow, 'cancelled'));
            workflowNotice(workflow, 'Workflow cancelado');
          }
          continue;
        }
        const target = change?.target;
        const workflowStepForProvider = !change && activeWorkflow && (!batch || mainStep)
          ? (mainStep ?? activeWorkflow.steps.find(step => step.id === activeWorkflow.stepId))
          : undefined;
        stepProvider = workflowStepForProvider
          ? await resolveStepProvider(workflowStepForProvider)
          : { driver, command, prefix, crossProvider: false };
        const isCrossProviderTurn = Boolean(!change && workflowStepForProvider && stepProvider.crossProvider);
        const settings = change?.configuration
          ?? (isCrossProviderTurn ? (workflowStepForProvider.models?.[stepProvider.driver.id] ?? {}) : configuration);
        const turnDriver = change ? (target?.driver ?? driver) : stepProvider.driver;
        const turnCommand = change ? (target?.command ?? command) : stepProvider.command;
        const turnPrefix = change ? (target?.prefix ?? prefix) : stepProvider.prefix;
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
        if (handoff) {
          if (interrupted || closing) {
            await finish?.('pending');
            if (closing) break;
            continue;
          }
          const report = turn.reportText();
          events.emit('activity', { kind: 'handoff', text: report, source });
          priorTurns.push({ kind: 'handoff', text: report, source });
          if (priorTurns.length > 12) priorTurns.shift();
          await persistHandoff();
        }
        if (onPlanReviewReady && activeWorkflow && activeWorkflow.openspecBaseline === undefined
          && activeWorkflow.steps.some(step => step.kind === 'plan-review' && (step.planSource ?? 'openspec') === 'openspec')) {
          activeWorkflow = { ...activeWorkflow, openspecBaseline: await snapshotOpenSpecChanges(cwd) };
        }
        const workflowStep = mainStep || activeWorkflow?.steps.find(step => step.id === activeWorkflow.stepId);
        const canRefresh = workflowStep?.contextTask && !activeWorkflow.pendingRevisionPrompt && prepareWorkflowPrompt;
        const prepared = preparePrompt ? await preparePrompt() : canRefresh
          ? await prepareWorkflowPrompt(
              workflowInput(activeWorkflow, { ...workflowStep, prompt: workflowStep.contextTask }).prompt,
              { isolated: isCrossProviderTurn },
            )
          : undefined;
        const { prompt: queuedPrompt, images } = change && (target || turnDriver.id !== 'antigravity') ? await change.prepare()
          : mainStep ? workflowInput(activeWorkflow, mainStep) : input;
        const prompt = prepared?.prompt ?? queuedPrompt;
        if (prepared && (prompt.length > 16000 || prompt.includes('\0'))) {
          throw new Error('Reduza o tamanho da mensagem, das skills ou do AGENTS.md para continuar.');
        }
        if (activeWorkflow) {
          const runningStepStates = workflowStepForProvider
            ? {
                ...(activeWorkflow.stepStates ?? {}),
                [workflowStepForProvider.id]: {
                  ...(activeWorkflow.stepStates?.[workflowStepForProvider.id] ?? {}),
                  provider: stepProvider.driver.id,
                  ...(stepProvider.fallbackFrom ? { fallbackFrom: stepProvider.fallbackFrom } : {}),
                },
              }
            : activeWorkflow.stepStates;
          activeWorkflow = {
            ...activeWorkflow,
            ...(runningStepStates ? { stepStates: runningStepStates } : {}),
            status: 'running',
            uncertain: true,
            pendingRevisionPrompt: undefined,
          };
          await checkpoint(activeWorkflow);
        }
        if (closing || interrupted) {
          if (activeWorkflow) await checkpoint({ ...activeWorkflow, status: 'interrupted' });
          change?.reject(new Error('Transferência de contexto interrompida.'));
          if (finish) await finish('pending');
          if (closing) break;
          continue;
        }
        if (!change && checkpoints?.beforeTurn) {
          turnLabel = message
            || (activeWorkflow ? `${activeWorkflow.name}${workflowStep ? ' · ' + workflowStep.name : ''}` : '')
            || (handoff ? (label || source || 'Repasse') : '');
          beforeCheckpoint = await checkpoints.beforeTurn({
            turnId: turn.id,
            label: turnLabel,
            isWorkflow: Boolean(activeWorkflow),
            isHandoff: Boolean(handoff),
          }).catch(error => {
            activity('error', 'Falha ao registrar checkpoint pré-turno. ' + error.message);
            return undefined;
          });
        }
        if (batch) {
          if (turn.initial && (message || activeWorkflow.images?.length)) {
            events.emit('activity', {
              kind: 'user',
              text: message,
              images: activeWorkflow.images,
              ...(beforeCheckpoint ? { checkpointId: beforeCheckpoint.id, checkpointPhase: 'before' } : {}),
            });
          }
          for (const step of batch) activity('notice', `${activeWorkflow.name} · ${step.name} · ${step.execution === 'subagent' ? 'Subagente iniciado' : 'Etapa iniciada'}`);
          childResults = batch.filter(step => step.execution === 'subagent').map(step => runWorkflowChild(activeWorkflow, step, settings, turnAbort.signal));
        }
        if (!batch || mainStep) {
          const resumeId = change || isCrossProviderTurn ? undefined : nativeId;
          const freshId = (change || isCrossProviderTurn) && turnDriver.id === 'claude' ? randomUUID() : newIdentity;
          const args = resumeId
            ? turnDriver.getResumeArgs({ nativeId: resumeId, background: true, prompt })
            : turnDriver.getPromptArgs(prompt, freshId);
          const baseArgs = change && turnDriver.id === 'claude' ? turnDriver.reportOnlyArgs(args) : args;
          const configured = configuredArgs(baseArgs, turnDriver.id, settings);
          if (!change && loadSkills && launchChatChild) {
            let approvalChain = Promise.resolve();
            const serializeApproval = (signal, action) => {
              const run = approvalChain.then(() => {
                if (signal.aborted || closing || interrupted || !worker) return toolText('O turno foi encerrado.', true);
                return action();
              });
              approvalChain = run.catch(() => {});
              return run;
            };
            const launched = new Map();
            const activeStep = activeWorkflow && (mainStep ?? activeWorkflow.steps.find(item => item.id === activeWorkflow.stepId));
            const workflowManaged = Boolean(activeStep?.transitions.some(item => item.waitForSubagents));
            const resolveProvider = id => {
              if (id === undefined || id === turnDriver.id) return turnDriver;
              if (Object.hasOwn(chatProviders, id)) return chatProviders[id];
              throw new Error(`Provedor "${id}" não reconhecido. Consulte list_subagent_providers.`);
            };
            const requireBinary = async (provider, id) => {
              if (id === undefined) return undefined;
              const binary = await availableChatProvider(provider);
              if (!binary) throw new Error(`Nenhuma instalação acessível de ${provider.displayName} foi encontrada.`);
              return binary;
            };
            const cancelLocalSubagent = async (childId, reason) => {
              const pendingController = queuedControllers.get(childId);
              if (pendingController) {
                const queuedEntry = queuedChatChildren.get(childId);
                pendingController.abort(new Error(reason || 'Subagente cancelado na fila via MCP.'));
                activity('notice', `Subagente removido da fila${reason ? ` (${reason})` : ''} · ${queuedEntry?.task?.slice(0, 200) || childId}`);
                return toolData({
                  id: childId,
                  previousStatus: 'queued',
                  status: 'interrupted',
                  cancelledFromQueue: true,
                  message: `Subagente ${childId} removido da fila.`,
                });
              }
              if (!cancelChatChild) return toolText('Cancelamento de subagente indisponível neste chat.', true);
              const cancelled = await cancelChatChild(childId, reason);
              if (!cancelled) return toolText('Subagente não encontrado neste chat.', true);
              if (!cancelled.alreadyFinished) {
                activity('notice', `Subagente interrompido${reason ? ` (${reason})` : ''} · ${cancelled.task?.slice(0, 200) || childId}`);
              }
              return toolData(cancelled);
            };
            chatMcp = await openChatMcp(mcpName, {
              skills: loadSkills,
              async providers() {
                const providers = await Promise.all(Object.values({ ...chatProviders, [turnDriver.id]: turnDriver })
                  .map(async provider => await availableChatProvider(provider)
                    ? { id: provider.id, name: provider.displayName } : null));
                return { currentProvider: turnDriver.id, providers: providers.filter(Boolean) };
              },
              async models(providerId) {
                const provider = resolveProvider(providerId);
                const models = await chatModelCatalog(provider, await requireBinary(provider, providerId));
                if (!models.length) throw new Error(providerId === undefined
                  ? 'O provedor atual não retornou seu catálogo de modelos.'
                  : `O provedor ${provider.displayName} não retornou seu catálogo de modelos.`);
                return { provider: provider.id, models };
              },
              subagents: listSubagents,
              ...(readChatChild ? { readSubagent } : {}),
              ...(cancelChatChild ? { cancelSubagent: cancelLocalSubagent } : {}),
              ...(resumeChatChild ? {
                async resumeSubagent(childId, extraPrompt, signal) {
                  return serializeApproval(signal, async () => {
                    const detail = [
                      `Subagente: ${childId}`,
                      extraPrompt ? `Instrução adicional: ${extraPrompt}` : '',
                    ].filter(Boolean).join('\n');
                    const allowed = await worker.requestApproval({ title: 'Retomar subagente no Agent Arsenal', detail, cwd }, signal);
                    if (!allowed || closing || interrupted || signal.aborted) return toolText('Retomada não autorizada.', true);
                    const resumed = await resumeChatChild(childId, extraPrompt, signal);
                    activity('notice', `Subagente retomado · ${resumed.task?.slice(0, 200) || resumed.id}`);
                    return toolData({
                      id: resumed.id,
                      provider: resumed.driver,
                      model: resumed.model ?? null,
                      effort: resumed.effort ?? null,
                      status: resumed.status ?? 'running',
                      message: `Subagente ${resumed.id} retomado.`,
                    });
                  });
                },
              } : {}),
              ...(listContextSessions ? {
                async listSessions(options) {
                  const items = await listContextSessions(options);
                  return toolData({ sessions: items });
                },
              } : {}),
              ...(closeContextSession ? {
                async closeSession(targetId, options, signal) {
                  if (queuedControllers.has(targetId)) {
                    return cancelLocalSubagent(targetId, options.reason);
                  }
                  const target = await closeContextSession(targetId, { ...options, inspectOnly: true });
                  if (!target) return toolText('Sessão não encontrada neste contexto.', true);
                  if (target.isSelf && !options.self) {
                    return toolText('Para encerrar o próprio orquestrador atual, informe self: true.', true);
                  }
                  const needsApproval = target.isSelf || !target.isChildOfCurrent;
                  if (needsApproval) {
                    return serializeApproval(signal, async () => {
                      const detail = [
                        `Sessão: ${target.title || target.task || target.id} (${target.id})`,
                        `Tipo: ${target.isSelf ? 'Orquestrador atual' : target.mode === 'background-subagent' ? 'Subagente' : 'Orquestrador/Terminal'}`,
                        options.reason ? `Motivo: ${options.reason}` : '',
                      ].filter(Boolean).join('\n');
                      const allowed = await worker.requestApproval({
                        title: target.isSelf ? 'Encerrar este orquestrador no Agent Arsenal' : 'Encerrar sessão no Agent Arsenal',
                        detail,
                        cwd,
                      }, signal);
                      if (!allowed || closing || interrupted || signal.aborted) return toolText('Encerramento de sessão não autorizado.', true);
                      const closed = await closeContextSession(targetId, options);
                      activity('notice', `Sessão encerrada · ${target.title || target.id}`);
                      return toolData(closed);
                    });
                  }
                  const closed = await closeContextSession(targetId, options);
                  activity('notice', `Sessão encerrada · ${target.title || target.id}`);
                  return toolData(closed);
                },
              } : {}),
              async launch(task, signal, role, scope, requested, providerId) {
                if (signal.aborted || closing || interrupted || !worker) return toolText('O turno foi encerrado.', true);
                const provider = resolveProvider(providerId);
                const launchKey = JSON.stringify([provider.id, task, role, scope, requested]);
                if (launched.has(launchKey)) return launched.get(launchKey);
                return serializeApproval(signal, async () => {
                  if (launched.has(launchKey)) return launched.get(launchKey);
                  const binary = await requireBinary(provider, providerId);
                  const childRole = role ?? lightweightRole(task);
                  const explicit = requested.model !== undefined || requested.effort !== undefined;
                  const sameProvider = provider.id === turnDriver.id;
                  const inherited = sameProvider ? settings : {};
                  const limits = sameProvider ? getLimits() : [];
                  const options = explicit
                    ? explicitSubagentOptions(provider.id,
                      sameProvider ? { ...settings, model: settings.model ?? effective.model } : inherited,
                      requested, await chatModelCatalog(provider, binary), childRole, limits)
                    : await childSettings(provider, inherited, undefined, childRole, limits, binary);
                  if (closing || interrupted || signal.aborted || !worker) return toolText('O turno foi encerrado.', true);
                  const modelSource = requested.model !== undefined ? 'escolhido' : 'automático';
                  const effortSource = requested.effort !== undefined ? 'escolhido' : 'automático';
                  const preview = `Provedor: ${provider.displayName}\nModelo: ${options.model ?? 'padrão do provedor'} (${modelSource})\nEsforço: ${options.effort ?? 'padrão do modelo'} (${effortSource})${requested.isolateWorktree ? '\nWorktree: isolada' : ''}`;
                  const detail = [preview, task, subagentScopePrompt(scope)].filter(Boolean).join('\n\n');
                  const allowed = await worker.requestApproval({ title: 'Lançar subagente no Agent Arsenal', detail, cwd }, signal);
                  if (!allowed || closing || interrupted || signal.aborted) return toolText('Lançamento não autorizado.', true);
                  const childId = randomUUID();
                  const reply = await startChatChild({ id: childId, driver: provider.id, task, configuration: options,
                    workflowManaged, scope, isolateWorktree: Boolean(requested.isolateWorktree), preview, modelSource, effortSource,
                    taskId: activeWorkflow?.id ?? turn.id, role: childRole }, signal, child => {
                    if (!activeWorkflow || !child?.wait) return;
                    const existingIndex = launchedSubagents.findIndex(item => item.id === child.id || item.id === childId);
                    const entry = { id: child.id, task, wait: child.wait, stop: child.stop };
                    if (existingIndex >= 0) launchedSubagents[existingIndex] = entry;
                    else launchedSubagents.push(entry);
                  }, true);
                  if (!reply.isError) launched.set(launchKey, reply);
                  return reply;
                });
              },
              ...(cronActions ? {
                cron: {
                  async schedule(args, signal) {
                    return serializeApproval(signal, async () => {
                      const scheduleSummary = args.scheduleType === 'cron'
                        ? `cron ${args.cronExpression}`
                        : args.scheduleType === 'interval'
                          ? `a cada ${args.intervalSeconds}s`
                          : args.delaySeconds
                            ? `única em ${args.delaySeconds}s`
                            : `única em ${args.runAt}`;
                      const detail = [
                        args.name ? `Nome: ${args.name}` : '',
                        `Agenda: ${scheduleSummary}`,
                        `Tarefa: ${args.task}`,
                        args.context ? `Contexto: ${args.context}` : '',
                      ].filter(Boolean).join('\n');
                      const allowed = await worker.requestApproval({ title: 'Agendar cron no Agent Arsenal', detail, cwd }, signal);
                      if (!allowed || closing || interrupted || signal.aborted) return toolText('Agendamento de cron não autorizado.', true);
                      const created = await cronActions.create({ ...args, createdBy: 'orchestrator' });
                      activity('notice', `Cron agendada · ${created.name} (${created.scheduleLabel})`);
                      return toolText(JSON.stringify({
                        id: created.id,
                        name: created.name,
                        status: created.status,
                        scheduleLabel: created.scheduleLabel,
                        nextRunAt: created.nextRunAt,
                        message: `Cron "${created.name}" agendada (${created.scheduleLabel}). Os resultados serão entregues neste chat em repasses separados.`,
                      }));
                    });
                  },
                  async list() {
                    const items = await cronActions.list();
                    return toolText(JSON.stringify(items.map(item => ({
                      id: item.id,
                      name: item.name,
                      status: item.status,
                      running: item.running,
                      scheduleLabel: item.scheduleLabel,
                      nextRunAt: item.nextRunAt,
                      lastRunAt: item.lastRunAt,
                      lastStatus: item.lastStatus,
                      runCount: item.runCount,
                      skippedCount: item.skippedCount,
                    }))));
                  },
                  async pause(id, paused) {
                    const updated = await cronActions.pause(id, paused);
                    activity('notice', `Cron ${paused ? 'pausada' : 'retomada'} · ${updated.name}`);
                    return toolText(JSON.stringify({ id: updated.id, name: updated.name, status: updated.status, nextRunAt: updated.nextRunAt }));
                  },
                  async cancel(id) {
                    const canceled = await cronActions.cancel(id);
                    activity('notice', `Cron cancelada · ${canceled.name}`);
                    return toolText(JSON.stringify({ id: canceled.id, name: canceled.name, status: canceled.status }));
                  },
                },
              } : {}),
            });
            if (closing || interrupted) {
              if (finish) await finish('pending');
              if (closing) break;
              continue;
            }
          }
          const antigravity = turnDriver.id === 'antigravity';
          const adapter = approvalAdapter(turnDriver.id, { args: configured, cwd, configuration: settings,
            nativeId: change && !target && (antigravity || turnDriver.id === 'codex') ? nativeId : resumeId,
            prompt, images, bootstrap: Boolean(change), transfer: Boolean(target),
            mcpServers: antigravity && chatMcp ? [chatMcp.acpServer] : undefined });
          const recorded = usage.total;
          const recordedUsage = usage;
          const baseByProvider = usage.byProvider ?? (recorded !== undefined ? { [driver.id]: recorded } : undefined);
          const previousNativeTotal = change || isCrossProviderTurn ? undefined : usage.nativeTotal;
          const previousNativeBreakdown = change || isCrossProviderTurn ? undefined : usage.nativeBreakdown;
          const providerArgs = adapter?.args ?? configured;
          const workerArgs = chatMcp && !antigravity ? chatMcp.args(turnDriver.id, providerArgs) : providerArgs;
          worker = startWorker(turnCommand, [...turnPrefix, ...workerArgs],
            cwd, turnDriver, adapter, commandApprovals,
            { resumed: Boolean(resumeId), nativeTotal: previousNativeTotal, nativeBreakdown: previousNativeBreakdown }, () => !target && autonomous);
          dispatched = true;
          if (!change) {
            usage = {
              ...conversationTokenTotals(recordedUsage, undefined, undefined),
              total: recorded,
              nativeTotal: isCrossProviderTurn ? recordedUsage.nativeTotal : previousNativeTotal,
              nativeBreakdown: isCrossProviderTurn ? recordedUsage.nativeBreakdown : previousNativeBreakdown,
              ...(baseByProvider ? { byProvider: baseByProvider } : {}),
            };
            events.emit('usage', usage);
          }
          let measured = /** @type {any} */ (undefined);
          worker.onUsage(({ current, nativeTotal, breakdown, nativeBreakdown }) => {
            const byProvider = current === undefined ? baseByProvider : accumulateProviderUsage(baseByProvider, turnDriver.id, current);
            measured = {
              ...conversationTokenTotals(recordedUsage, current, breakdown),
              current,
              nativeTotal: isCrossProviderTurn ? recordedUsage.nativeTotal : nativeTotal,
              breakdown,
              nativeBreakdown: isCrossProviderTurn ? recordedUsage.nativeBreakdown : nativeBreakdown,
              total: current === undefined ? recorded : (recorded ?? 0) + current,
              ...(byProvider ? { byProvider } : {}),
            };
            if (!change) {
              usage = measured;
              events.emit('usage', usage);
            }
          });
          worker.onLimits((windows, replace) => { if (!target && !isCrossProviderTurn) events.emit('limits', windows, replace); });
          events.emit('data', '\r\n' + (change ? '[Transferindo contexto para a nova sessão]' : (label || '[Repasse]')) + '\r\n');
          if (activeWorkflow && !batch) {
            if (turn.initial && (message || images?.length)) {
              events.emit('activity', {
                kind: 'user',
                text: message,
                images,
                ...(beforeCheckpoint ? { checkpointId: beforeCheckpoint.id, checkpointPhase: 'before' } : {}),
              });
            }
            workflowNotice(activeWorkflow, turn.continuation ? `Início após ${activeWorkflow.event}` : 'Etapa iniciada');
          } else if (!activeWorkflow && !change && !handoff) {
            events.emit('activity', {
              kind: 'user',
              text: message,
              images,
              ...(beforeCheckpoint ? { checkpointId: beforeCheckpoint.id, checkpointPhase: 'before' } : {}),
            });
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
            if (isCrossProviderTurn) return;
            nativeId = id;
            events.emit('identity', id);
          });
          worker.onModel((model, effort) => {
            const observed = reportedModel(model, effort);
            if (change) candidateModel = observed;
            else if (!isCrossProviderTurn) {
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
          if (saveTaskUsage) await recordTask({ id: activeWorkflow?.id ?? turn.id, kind: 'turn', role: handoff ? 'handoff' : change ? 'transfer' : 'orchestrator',
            provider: turnDriver.id, step: mainStep?.id ?? activeWorkflow?.stepId, iteration: activeWorkflow?.iteration,
            model: isCrossProviderTurn ? settings.model : (effective.model ?? settings.model),
            effort: isCrossProviderTurn ? settings.effort : (effective.effort ?? settings.effort), total: measured?.current, tokens: measured?.breakdown,
            exitCode: result.exitCode, interrupted: mainInterrupted });
          if (prepared && nativeId && !isCrossProviderTurn && result.exitCode === 0 && !mainInterrupted) prepared.commit?.();
          if (mainStep && result.exitCode === 0 && !mainInterrupted) activity('notice', `${activeWorkflow.name} · ${mainStep.name} · Turno concluído`);
          if (change) {
            if (interrupted || closing) throw new Error('Transferência de contexto interrompida.');
            if (result.exitCode !== 0 || !candidateId || candidateId === nativeId) {
              throw new Error('O provedor não concluiu a transferência para uma nova sessão.');
            }
            const nextUsage = measured ?? { ...conversationTokenTotals(recordedUsage, undefined, undefined), total: recorded,
              ...(baseByProvider ? { byProvider: baseByProvider } : {}) };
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
          } else if (!activeWorkflow && result.report?.trim()) {
            priorTurns.push({ kind: 'assistant', text: result.report.trim() });
            if (priorTurns.length > 12) priorTurns.splice(0, priorTurns.length - 12);
          }
        }
      } catch (error) {
        failed = true;
        change?.reject(error);
        events.emit('data', '\r\n[Falha ao iniciar o turno: ' + error.message + ']\r\n');
        activity('error', 'Falha ao iniciar o turno. ' + error.message);
        if (activeWorkflow && !dispatched && !childResults.length) {
          await finalizeTurnCheckpoint({ exitCode: result.exitCode, interrupted: true, failed: true });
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
                subagentReports = outcomes.map(item => ({ name: item.task.slice(0, 120), event: 'Subagente concluído',
                  report: (item.fullReport ?? item.report).trim(), reportPath: item.reportPath }));
              }
            }
          }
          if (mainStep) {
            results.unshift({
              step: mainStep,
              result,
              interrupted: mainInterrupted || (!dispatched && (interrupted || closing)),
              subagentReports,
              subagentHold,
              provider: stepProvider.driver.id,
              ...(stepProvider.fallbackFrom ? { fallbackFrom: stepProvider.fallbackFrom } : {}),
            });
          }
          if (workflowCancelRequested) {
            workflowCancelRequested = false;
            workflowStopLoopRequested = false;
            await checkpoint(finishWorkflow(activeWorkflow, 'cancelled'));
            workflowNotice(activeWorkflow, 'Workflow cancelado');
          } else {
            const runForNext = workflowStopLoopRequested ? { ...activeWorkflow, loopStopRequested: true } : activeWorkflow;
            const next = batch
              ? nextWorkflowBatch(runForNext, results)
              : nextWorkflowStep(runForNext, result, interrupted || closing, nativeId, {
                  provider: stepProvider.driver.id,
                  ...(stepProvider.fallbackFrom ? { fallbackFrom: stepProvider.fallbackFrom } : {}),
                });
            workflowStopLoopRequested = Boolean(next.loopStopRequested);
            await checkpoint(next);
            if (['completed', 'failed', 'interrupted', 'cancelled'].includes(next.status)) {
              await recordTask({ id: next.id, kind: 'workflow', status: next.status, provider: driver.id });
            }
            workflowNotice(activeWorkflow, next.status === 'interrupted' ? 'Etapa interrompida' : next.event);
            await finalizeTurnCheckpoint({
              exitCode: result.exitCode,
              interrupted: closing || interrupted || mainInterrupted,
              failed,
            });
            if (next.status === 'awaiting-review' && typeof onPlanReviewReady === 'function') {
              const reviewStep = activeWorkflow.steps.find(item => item.id === next.stepId);
              await Promise.resolve(onPlanReviewReady({ run: next, step: reviewStep, report: result.fullReport ?? result.report ?? '' }))
                .catch(error => activity('error', 'Falha ao preparar a revisão do plano. ' + error.message));
            }
            if (next.status === 'ready') {
              if (closing || interrupted) {
                if (workflowCancelRequested) {
                  workflowCancelRequested = false;
                  workflowStopLoopRequested = false;
                  await checkpoint(finishWorkflow(next, 'cancelled'));
                  workflowNotice(next, 'Workflow cancelado');
                } else {
                  await checkpoint({ ...next, status: 'interrupted', pendingDelaySeconds: undefined });
                }
              } else if (next.pendingDelaySeconds > 0) {
                const waitReason = await waitLoopDelay(next.pendingDelaySeconds, next);
                if (waitReason === 'cancel' || workflowCancelRequested) {
                  workflowCancelRequested = false;
                  workflowStopLoopRequested = false;
                  await checkpoint(finishWorkflow(next, 'cancelled'));
                  workflowNotice(next, 'Workflow cancelado');
                } else if (waitReason === 'stop-loop') {
                  workflowStopLoopRequested = false;
                  const stopped = stopWorkflowLoop(next) ?? finishWorkflow(next, 'completed');
                  await checkpoint(stopped);
                  workflowNotice(next, stopped.event || 'Loop encerrado pelo usuário');
                  if (stopped.status === 'ready') queue.unshift(workflowTurn(stopped, { continuation: true }));
                } else if (waitReason === 'interrupted' || closing || interrupted) {
                  await checkpoint({ ...next, status: 'interrupted', pendingDelaySeconds: undefined });
                } else {
                  queue.unshift(workflowTurn({ ...next, pendingDelaySeconds: undefined }, { continuation: true }));
                }
              } else {
                queue.unshift(workflowTurn(next, { continuation: true }));
              }
            }
          }
        } catch (error) {
          workflow = { ...activeWorkflow, status: 'interrupted', uncertain: true, event: 'Falha ao salvar o resultado' };
          events.emit('state');
          activity('error', 'Falha ao salvar o resultado do workflow. ' + error.message);
        }
      }
      await finalizeTurnCheckpoint({
        exitCode: result.exitCode,
        interrupted: closing || interrupted || mainInterrupted,
        failed,
      });
      if (finish) {
        const deliveryState = (closing || interrupted || mainInterrupted)
          ? 'pending'
          : (!failed && result.exitCode === 0 ? 'answered' : 'failed');
        await Promise.resolve().then(() => finish(deliveryState))
          .catch(error => {
            events.emit('data', '\r\n[Falha ao registrar o repasse: ' + error.message + ']\r\n');
            activity('error', 'Falha ao registrar o repasse. ' + error.message);
          });
      }
    }
    running = false;
    turnAbort = undefined;
    events.emit('state');
    if (closing) events.emit('exit', { exitCode: 0 });
    else onQueueDrain?.();
  }

  function subscribe(event, callback) {
    events.on(event, callback);
    return { dispose: () => events.off(event, callback) };
  }
  const canRunWorkflow = () => !running && !closing && !queue.length;
  const unfinishedWorkflow = () => workflow && ['paused', 'failed', 'interrupted', 'awaiting-review'].includes(workflow.status);
  function workflowTurn(run, flags = {}) {
    const step = run.steps.find(item => item.id === run.stepId);
    const { prompt } = run.pending ? { prompt: step.prompt } : workflowInput(run, step);
    return { ...flags, workflow: run, prompt, message: run.message,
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
    getWorkflow: () => workflow,
    startWorkflow(run, options = {}) {
      if (!canRunWorkflow()) throw new Error('Aguarde o chat ficar livre para iniciar o workflow.');
      if (unfinishedWorkflow() && !options?.replace) throw new Error('Retome ou cancele o workflow anterior antes de iniciar outro.');
      workflowCancelRequested = false;
      workflowStopLoopRequested = false;
      const enriched = (run.pending || run.runMode !== 'full') && !run.orchestratorContext?.length && priorTurns.length
        ? { ...run, orchestratorContext: extractOrchestratorContext(priorTurns) }
        : run;
      queue.push(workflowTurn(enriched, { initial: true }));
      void drain();
    },
    controlWorkflow(id, action, confirmed) {
      if (closing || !workflow || workflow.id !== id) throw new Error('Este workflow não pode ser retomado ou cancelado agora.');
      if (action === 'resume') {
        if (!canRunWorkflow() || !unfinishedWorkflow()) throw new Error('Este workflow não pode ser retomado ou cancelado agora.');
        if (workflow.uncertain && confirmed !== true) throw new Error('Confirme a repetição da etapa com resultado incerto.');
        workflowCancelRequested = false;
        workflowStopLoopRequested = false;
        queue.push(workflowTurn(workflow));
        void drain();
      } else if (action === 'cancel') {
        if (running && ['ready', 'running'].includes(workflow.status)) {
          workflowCancelRequested = true;
          if (loopDelayCancel) loopDelayCancel('cancel');
          else {
            interrupted = true;
            stopWorkers();
          }
          return;
        }
        if (!canRunWorkflow() || !unfinishedWorkflow()) throw new Error('Este workflow não pode ser retomado ou cancelado agora.');
        queue.push({ workflowControl: 'cancel' });
        void drain();
      } else if (action === 'stop-loop') {
        if (!hasWorkflowLoop(workflow)) throw new Error('Este workflow não possui loop ativo.');
        if (loopDelayCancel) {
          loopDelayCancel('stop-loop');
          return;
        }
        if (running && ['ready', 'running'].includes(workflow.status)) {
          workflowStopLoopRequested = true;
          workflow = { ...workflow, loopStopRequested: true };
          events.emit('state');
          workflowNotice(workflow, 'Encerramento do loop solicitado');
          return;
        }
        if (!canRunWorkflow() || !unfinishedWorkflow()) throw new Error('Este workflow não pode encerrar o loop agora.');
        queue.push({ workflowControl: 'stop-loop' });
        void drain();
      } else throw new Error('Ação inválida para o workflow.');
    },
    decideWorkflowPlanReview(runId, { action = '', report = '', revisionPrompt = '', firstOpenSpec = undefined } = {}) {
      if (closing || !workflow || workflow.id !== runId || workflow.status !== 'awaiting-review') {
        throw new Error('Este workflow não está aguardando revisão de plano.');
      }
      if (!canRunWorkflow()) {
        throw new Error('Aguarde o chat ficar livre para decidir a revisão do plano.');
      }
      if (!['approve', 'revise', 'cancel'].includes(action)) {
        throw new Error('Ação inválida para a revisão do plano.');
      }
      if (action === 'revise' && !revisionPrompt.trim()) {
        throw new Error('Informe os ajustes desejados para revisar o plano.');
      }
      queue.push({ workflowControl: 'plan-review', planReviewAction: action, report, revisionPrompt, firstOpenSpec });
      void drain();
    },
    push(turn, options) {
      const force = options === true || options?.force === true;
      if (closing || queue.length >= 32) return false;
      const entry = { ...turn, id: turn.id || randomUUID() };
      if (force) queue.unshift(entry);
      else queue.push(entry);
      if (running) {
        if (force && !interrupted) {
          interrupted = true;
          stopWorkers();
        }
        events.emit('state');
      } else void drain();
      return true;
    },
    forceMessage(id) {
      const index = queue.findIndex(turn => !turn.handoff && !turn.change && !turn.workflow && !turn.workflowControl && turn.id === id);
      if (closing || index < 0) return false;
      const [entry] = queue.splice(index, 1);
      queue.unshift(entry);
      if (running) {
        if (!interrupted) {
          interrupted = true;
          stopWorkers();
        }
        events.emit('state');
      } else void drain();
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
    onCheckpoint: callback => subscribe('checkpoint', callback),
    preview: () => worker?.preview() ?? emptyPreview,
    getPids: () => workers().map(active => active.pid).filter(pid => Number.isInteger(pid) && pid > 0),
    state,
    registerSubagentApprovals(active, provider, task) {
      subagentApprovals.set(active, [provider, task.slice(0, 120)].filter(Boolean).join(' · '));
      const subscription = active.onApproval(() => {
        if (closing) declinePending(active);
        else events.emit('state');
      });
      active.onExit(() => {
        subscription.dispose();
        subagentApprovals.delete(active);
        if (!closing) events.emit('state');
      });
    },
    acceptsSubagentApprovalsAutomatically: () => !closing && autonomous,
    setAutonomous(enabled) {
      if (closing) return false;
      const next = Boolean(enabled);
      if (autonomous === next) return true;
      autonomous = next;
      if (autonomous) {
        for (const active of approvalWorkers()) {
          for (const approval of active.approvals()) {
            active.decide(approval.id, true);
          }
        }
      }
      events.emit('state');
      onAutonomousChange?.(autonomous);
      return true;
    },
    cancelQueuedSubagent(id, reason) {
      const controller = queuedControllers.get(id);
      if (!controller) return false;
      const queuedEntry = queuedChatChildren.get(id);
      controller.abort(new Error(reason || 'Subagente cancelado na fila.'));
      activity('notice', `Subagente removido da fila${reason ? ` (${reason})` : ''} · ${queuedEntry?.task?.slice(0, 200) || id}`);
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
    decide: (id, allowed, remember) => !closing && approvalWorkers().some(active =>
      (!interrupted || subagentApprovals.has(active)) && active.decide(id, allowed, remember)),
    answer: (id, answers) => !closing && approvalWorkers().some(active =>
      (!interrupted || subagentApprovals.has(active)) && active.answer(id, answers)),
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
      for (const active of subagentApprovals.keys()) declinePending(active);
      for (const turn of queue) turn.change?.reject(new Error('A sessão foi encerrada.'));
      queue.length = 0;
      stopWorkers();
      if (!running) queueMicrotask(() => events.emit('exit', { exitCode: 0 }));
    },
  };
}

module.exports = { startOrchestrator };
