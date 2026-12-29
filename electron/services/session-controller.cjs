const { EventEmitter } = require('node:events');
const { randomUUID } = require('node:crypto');
const { normalizeCustomSessionTitle, SESSION_TITLE_LIMIT, summarizeSessionTitle } = require('../../shared/session-title.mjs');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const fs = require('node:fs');
const memory = require('./contexts.cjs');
const { resolveSkills, buildSkillRequest, buildSkillInstructions } = require('./session-skills.cjs');
const { readProjectInstructions } = require('./project-instructions.cjs');
const { validateMessageImages } = require('./message-images.cjs');
const { readConversationGitLocal, listBranchPulls } = require('./conversation-git.cjs');
const { githubPr } = require('./github-pr.cjs');
const { conversationLog } = require('./conversation-log.cjs');
const { coalesce } = require('./coalesce.cjs');
const { invalidateWorkspaceFileCache } = require('./code-workspace.cjs');
const { createCheckpointStore, isGitRepository } = require('./turn-checkpoints.cjs');
const { tokenSnapshot, aggregateOrchestratorUsage } = require('../providers/usage.cjs');
const { modelCatalog, launchOptions } = require('../providers/models.cjs');
const { prepareWorkflow, restoreWorkflow, workflowSummary } = require('./workflows.cjs');
const { findCodexConversation } = require('../providers/codex/history.cjs');
const { DEFAULT_CAVEMAN_MODE, parseCavemanMode } = require('./caveman.cjs');
const {
  createPlanReview,
  addReviewComment,
  removeReviewComment,
  setTaskApproval,
  setAllTasksApproval,
  setGeneralNote,
  startSkillReviewEntry,
  completeSkillReviewEntry,
  toggleSkillReviewInRevision,
  removeSkillReviewEntry,
  buildSkillReviewPrompt,
  readSkillReviewReport,
  buildApprovalPrompt,
  buildRevisionPrompt,
  resolveOpenSpecChangeDocuments,
  resolveWorkflowOpenSpecDocuments,
  finalizeReview,
} = require('./plan-review.cjs');

const execFileAsync = promisify(execFile);

function createSessionController(deps) {
  const {
    sessions,
    drivers,
    registry,
    workflowStore,
    projectStore,
    telemetryHistory,
    activeMemoryRuns,
    deletingSessions,
    getProject,
    selectedMemory,
    activateProject,
    snapshot,
    withMemory,
    runSkillReviewWorker,
    launchSession,
    stopSession,
    prepareSessionTransfer,
    cancelQueuedSubagents,
    cronScheduler,
    onEmit,
    githubPrService = githubPr,
  } = deps;

  const events = new EventEmitter();
  events.setMaxListeners(50);

  function emit(event) {
    try { onEmit?.(event); } catch (error) { console.warn('Emit listener:', error?.message || error); }
    events.emit('event', event);
  }

  function onEvent(listener) {
    events.on('event', listener);
    return () => events.off('event', listener);
  }

  const contextChanged = coalesce(() => emit({ type: 'context-changed' }), { wait: 150, maxWait: 600 });

  function integratedSession(expected, contextId, id) {
    const storage = selectedMemory(expected);
    const session = sessions.get(id);
    if (!session?.handoffQueue || session.contextStorage !== storage || session.contextId !== contextId
      || session.exited || session.stopping || deletingSessions.has(id)) {
      throw new Error('O orquestrador integrado foi encerrado.');
    }
    return session;
  }

  async function selectProject(directory) {
    const saved = await projectStore().load();
    if (!saved.projects.some(item => item.directory === directory) || !fs.existsSync(directory)) {
      throw new Error('O projeto salvo está indisponível.');
    }
    await activateProject(directory);
    await projectStore().select(directory);
    emit({ type: 'workspace-changed' });
    return snapshot();
  }

  async function listContexts(expected) {
    return memory.listContexts(selectedMemory(expected));
  }

  async function readContext(expected, contextId) {
    return memory.getContext(selectedMemory(expected), contextId);
  }

  async function createContext(expected, name) {
    const storage = selectedMemory(expected);
    const created = await withMemory(storage, () => memory.createContext(storage, name));
    contextChanged();
    return created;
  }

  async function saveMemory(expected, contextId, kind, text) {
    const storage = selectedMemory(expected);
    await withMemory(storage, () => memory.saveMemory(storage, contextId, kind, text));
    contextChanged();
  }

  async function saveHandoff(expected, contextId, sessionId, text) {
    const storage = selectedMemory(expected);
    await withMemory(storage, () => {
      if (deletingSessions.has(sessionId)) throw new Error('A sessão está sendo excluída.');
      return memory.saveHandoff(storage, contextId, sessionId, text);
    });
    contextChanged();
  }

  async function readConversationGit(expected, contextId, id, includePulls) {
    const directory = await resolveSessionWorkingDir(selectedMemory(expected), expected, contextId, id);
    if (includePulls !== true) return readConversationGitLocal(directory);
    const summary = await githubPrService.readSummary(directory);
    if (summary.branch && !summary.pull && !['ok', 'not_github_repo', 'detached_head'].includes(summary.accessState)) {
      // Preserve public PR links when the account or CLI cannot load the full status.
      return { ...summary, pullRequests: await listBranchPulls(directory, summary.branch, { publicOnly: true }) };
    }
    return summary;
  }

  async function readConversationPrDetails(expected, contextId, id) {
    return githubPrService.readDetails(await resolveSessionWorkingDir(selectedMemory(expected), expected, contextId, id));
  }

  async function createConversationPr(expected, contextId, id, input) {
    return githubPrService.create(await resolveSessionWorkingDir(selectedMemory(expected), expected, contextId, id), input);
  }

  function childStatus(entry, liveSession) {
    if (liveSession) {
      if (liveSession.interrupted || liveSession.stopping) return 'interrupted';
      if (!liveSession.exited) return 'running';
      if (liveSession.exitCode === 0) return 'completed';
      return 'failed';
    }
    if (entry?.interrupted) return 'interrupted';
    if (entry?.exitCode === 0) return 'completed';
    if (entry?.exitCode !== undefined) return 'failed';
    return entry?.live ? 'running' : 'interrupted';
  }

  async function resolveConversationUsage(storage, contextId, id, ownUsage, isSubagent, before) {
    if (isSubagent || before !== undefined) return tokenSnapshot(ownUsage);
    const diskChildren = await memory.listChildSessionUsage(storage, contextId, id);
    const liveChildren = new Map();
    for (const [childId, runEntry] of activeMemoryRuns.entries()) {
      const live = runEntry?.session;
      if (live && live.contextStorage === storage && live.contextId === contextId
        && live.parentId === id && live.mode === 'background-subagent') {
        liveChildren.set(childId, live);
      }
    }
    for (const [childId, live] of sessions.entries()) {
      if (live && live.contextStorage === storage && live.contextId === contextId
        && live.parentId === id && live.mode === 'background-subagent') {
        liveChildren.set(childId, live);
      }
    }
    const mergedById = new Map();
    for (const disk of diskChildren) {
      const live = liveChildren.get(disk.id);
      mergedById.set(disk.id, live ? {
        ...disk,
        title: live.description?.customTitle || live.title || disk.title || live.task || 'Subagente',
        driver: live.driver ?? disk.driver,
        providerName: live.name ?? disk.providerName,
        model: live.effective?.model ?? live.model ?? disk.model,
        effort: live.effective?.effort ?? live.effort ?? disk.effort,
        workflowChild: live.workflowChild ?? disk.workflowChild,
        cronManaged: live.cronManaged ?? disk.cronManaged,
        startedAt: live.startedAt ?? disk.startedAt,
        status: childStatus(disk, live),
        usage: live.usage ?? disk.usage,
      } : {
        ...disk,
        status: childStatus(disk),
      });
    }
    for (const [childId, live] of liveChildren.entries()) {
      if (mergedById.has(childId)) continue;
      mergedById.set(childId, {
        id: childId,
        title: live.description?.customTitle || live.title || live.task || 'Subagente',
        driver: live.driver,
        providerName: live.name,
        model: live.effective?.model ?? live.model,
        effort: live.effective?.effort ?? live.effort,
        workflowChild: Boolean(live.workflowChild),
        cronManaged: Boolean(live.cronManaged),
        startedAt: live.startedAt ?? live.description?.startedAt,
        status: childStatus(undefined, live),
        usage: live.usage,
      });
    }
    const merged = [...mergedById.values()].sort((a, b) => (b.startedAt ?? '').localeCompare(a.startedAt ?? ''));
    return aggregateOrchestratorUsage(ownUsage, merged);
  }

  async function resolveSessionWorkingDir(storage, expected, contextId, id) {
    const session = sessions.get(id) ?? activeMemoryRuns.get(id)?.session;
    if (session?.contextStorage === storage && session.contextId === contextId) {
      return session.workingDirectory ?? expected;
    }
    const agent = await memory.readAgentRecord(storage, contextId, id);
    return agent.worktree?.path ?? expected;
  }

  async function readSessionCheckpoints(storage, contextId, id) {
    return createCheckpointStore(memory.sessionCheckpointsDir(storage, contextId, id)).list().catch(() => []);
  }

  async function readConversation(expected, contextId, id, before) {
    const storage = selectedMemory(expected);
    const session = sessions.get(id) ?? activeMemoryRuns.get(id)?.session;
    if (session?.conversation && session.contextStorage === storage && session.contextId === contextId) {
      const usage = await resolveConversationUsage(storage, contextId, id, session.usage, session.mode === 'background-subagent', before);
      const live = session.conversation;
      // Sessões retomadas guardam só uma janela recente em memória; o que é mais antigo vem do disco.
      const olderOnDisk = before !== undefined && live.hasOlder?.() && before <= (live.firstSeq() ?? 0);
      const older = olderOnDisk ? await memory.readConversationTail(storage, contextId, id, { before }) : undefined;
      const page = { ...(older ? conversationLog(older.entries, { hasOlder: !older.complete }).page(before) : live.page(before)),
        usage, limits: session.limits };
      const planReview = before === undefined ? await memory.readPlanReview(storage, contextId, id) : undefined;
      const checkpoints = before === undefined && session.mode !== 'background-subagent'
        ? await readSessionCheckpoints(storage, contextId, id)
        : undefined;
      if (session.mode === 'background-subagent') {
        return {
          ...page,
          running: !session.exited,
          queued: 0,
          autonomous: Boolean(session.autonomous),
          approvals: session.pty?.approvals?.() ?? [],
          questions: session.pty?.questions?.() ?? [],
          preview: session.pty?.preview?.(),
          ...(planReview !== undefined ? { planReview } : {}),
        };
      }
      return {
        ...page,
        ...session.pty.state(),
        preview: session.pty.preview(),
        ...(planReview !== undefined ? { planReview } : {}),
        ...(checkpoints !== undefined ? { checkpoints } : {}),
      };
    }
    if (session?.driver === 'antigravity' && session.contextStorage === storage && session.contextId === contextId) {
      const usage = await resolveConversationUsage(storage, contextId, id, session.usage, session.mode === 'background-subagent', before);
      return { ...conversationLog().page(before), usage, running: false, queued: 0 };
    }
    // Só a cauda do arquivo é lida: abrir uma sessão não depende do tamanho do histórico.
    const tail = await memory.readConversationTail(storage, contextId, id, { before });
    const log = conversationLog(tail.entries, { hasOlder: !tail.complete });
    const agent = await memory.readAgentRecord(storage, contextId, id);
    if (!log.revision() && tail.complete) {
      const { mode, task, result } = agent;
      if (mode === 'background-subagent') {
        log.add({ kind: 'user', text: task });
        log.add({ kind: 'assistant', text: result });
      }
    }
    const usage = await resolveConversationUsage(storage, contextId, id, agent.usage, agent.mode === 'background-subagent', before);
    const workflow = agent.integrated && before === undefined ? restoreWorkflow(await memory.readWorkflow(storage, contextId, id)) : undefined;
    const planReview = agent.integrated && before === undefined ? await memory.readPlanReview(storage, contextId, id) : undefined;
    const checkpoints = before === undefined && agent.mode !== 'background-subagent'
      ? await readSessionCheckpoints(storage, contextId, id)
      : undefined;
    return {
      ...log.page(before),
      usage,
      workflow: workflowSummary(workflow),
      ...(planReview !== undefined ? { planReview } : {}),
      ...(checkpoints !== undefined ? { checkpoints } : {}),
      running: false,
      queued: 0,
    };
  }

  async function listCheckpoints(expected, contextId, id) {
    const storage = selectedMemory(expected);
    const workingDirectory = await resolveSessionWorkingDir(storage, expected, contextId, id);
    const exists = Boolean(workingDirectory && fs.statSync(workingDirectory, { throwIfNoEntry: false })?.isDirectory());
    const checkpoints = await readSessionCheckpoints(storage, contextId, id);
    return {
      workingDirectory,
      exists,
      isGitRepo: exists ? await isGitRepository(workingDirectory) : false,
      checkpoints,
    };
  }

  async function previewCheckpoint(expected, contextId, id, checkpointId) {
    const storage = selectedMemory(expected);
    const workingDirectory = await resolveSessionWorkingDir(storage, expected, contextId, id);
    if (!workingDirectory || !fs.statSync(workingDirectory, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error('A pasta de trabalho desta sessão não está disponível no disco.');
    }
    const store = createCheckpointStore(memory.sessionCheckpointsDir(storage, contextId, id));
    const preview = await store.previewRestore({ workingDirectory, checkpointId });
    const session = sessions.get(id) ?? activeMemoryRuns.get(id)?.session;
    const liveWorkflow = session?.contextStorage === storage && session.contextId === contextId
      ? session.pty?.getWorkflow?.()
      : undefined;
    const savedWorkflow = liveWorkflow ?? await memory.readWorkflow(storage, contextId, id).catch(() => undefined);
    const savedPlanReview = await memory.readPlanReview(storage, contextId, id).catch(() => null);
    return {
      ...preview,
      hasWorkflow: Boolean(savedWorkflow || savedPlanReview),
    };
  }

  async function restoreCheckpoint(expected, contextId, id, checkpointId, options = {}) {
    const storage = selectedMemory(expected);
    return withMemory(storage, async () => {
      if (deletingSessions.has(id)) throw new Error('A sessão está sendo excluída.');
      const session = sessions.get(id) ?? activeMemoryRuns.get(id)?.session;
      const ownedLive = session && session.contextStorage === storage && session.contextId === contextId ? session : undefined;
      if (ownedLive?.pty?.state?.().running || (ownedLive?.mode === 'background-subagent' && !ownedLive.exited)) {
        throw new Error('Aguarde o turno atual terminar antes de restaurar arquivos.');
      }
      const workingDirectory = await resolveSessionWorkingDir(storage, expected, contextId, id);
      if (!workingDirectory || !fs.statSync(workingDirectory, { throwIfNoEntry: false })?.isDirectory()) {
        throw new Error('A pasta de trabalho desta sessão não está disponível no disco.');
      }
      const store = createCheckpointStore(memory.sessionCheckpointsDir(storage, contextId, id));
      const target = await store.get(checkpointId);
      if (!target) {
        throw new Error('Checkpoint não encontrado para esta sessão.');
      }
      const result = await store.applyRestore({
        workingDirectory,
        checkpointId,
        stateToken: options?.stateToken,
        includePaths: options?.includePaths,
      });
      invalidateWorkspaceFileCache(workingDirectory);

      const targetDesc = target.phase === 'before'
        ? 'antes da mensagem'
        : target.phase === 'after'
          ? 'após a resposta'
          : target.kind === 'pre-restore'
            ? 'o estado anterior à restauração'
            : 'o ponto selecionado';
      const labelPart = target.label ? ` ("${target.label}")` : '';
      const fileWord = result.appliedCount === 1 ? 'arquivo' : 'arquivos';
      const noticeText = `Arquivos restaurados para ${targetDesc}${labelPart} (${result.appliedCount} ${fileWord}). Histórico da conversa e progresso do workflow preservados.`;
      const noticePayload = {
        restoredAt: new Date().toISOString(),
        targetCheckpointId: checkpointId,
        preRestoreCheckpointId: result.checkpointId,
        targetLabel: target.label,
        targetPhase: target.phase,
        appliedCount: result.appliedCount,
        appliedPaths: result.appliedPaths,
      };

      if (ownedLive?.conversation) {
        ownedLive.conversation.add({
          kind: 'notice',
          text: noticeText,
          checkpointId: result.checkpointId,
          checkpointPhase: 'pre-restore',
        });
        await ownedLive.saveOutput?.(true);
      } else {
        const tail = await memory.readConversationTail(storage, contextId, id, { limit: 1 });
        const log = conversationLog(tail.entries, { hasOlder: !tail.complete });
        log.add({
          kind: 'notice',
          text: noticeText,
          checkpointId: result.checkpointId,
          checkpointPhase: 'pre-restore',
        });
        await memory.appendConversation(storage, contextId, id, log.takeDirty());
      }

      const activeRun = activeMemoryRuns.get(id);
      if (activeRun?.storage === storage && activeRun.contextId === contextId && activeRun.pendingRestoreNotice) {
        await activeRun.pendingRestoreNotice(noticePayload);
      } else {
        await memory.savePendingRestoreNotice(storage, contextId, id, noticePayload);
      }

      emit({ type: 'conversation-changed', id });
      contextChanged();
      return result;
    });
  }

  async function launch(options, { announce = false } = {}) {
    const directory = getProject();
    if (!directory || options?.project !== directory || !fs.existsSync(directory)) {
      throw new Error('Selecione um projeto válido.');
    }
    const contextStorage = selectedMemory(directory);
    const start = () => launchSession(options, directory, contextStorage);
    const session = await (options.mode === 'background-subagent' ? start() : withMemory(contextStorage, start));
    if (announce) emit({ type: 'session-launched', session });
    emit({ type: 'session-opened', session, resumed: false });
    return session;
  }

  async function resumeAgent(options, { announce = false } = {}) {
    const directory = getProject();
    const contextStorage = selectedMemory(options?.project);
    const reservation = await withMemory(contextStorage, async () => {
      if (deletingSessions.has(options.id)) throw new Error('A sessão está sendo excluída.');
      const current = sessions.get(options.id);
      const switchToIntegrated = options.integrated === true;
      if (current && !current.exited) {
        if (!switchToIntegrated || current.handoffQueue || current.mode !== 'interactive'
          || current.contextStorage !== contextStorage || current.contextId !== options.contextId) {
          throw new Error('Este agente já está em execução.');
        }
        await stopSession(current);
        await current.finished;
      }
      if (activeMemoryRuns.has(options.id)) throw new Error('A gravação da sessão anterior ainda está sendo concluída.');
      const previous = await memory.readAgent(contextStorage, options.contextId, options.id);
      if (options.canvas && !options.fresh && !previous.nativeId) throw new Error('Histórico nativo indisponível para retomada.');
      if (options.canvas && previous.worktree?.path && !fs.statSync(previous.worktree.path, { throwIfNoEntry: false })?.isDirectory()) {
        if (!options.useProjectDirectory || !fs.statSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
          throw new Error('[canvas-worktree] A worktree desta sessão está indisponível.');
        }
        previous.worktree = undefined;
      }
      if (previous.workflowChild) throw new Error('Retome esta etapa pelo workflow do orquestrador.');
      const driver = previous.driver || Object.values(drivers).find(candidate => candidate.displayName === previous.agent)?.id;
      if (previous.mode === 'background-subagent' && previous.exitCode === 0) throw new Error('O subagente já foi concluído.');
      const background = previous.mode === 'background-subagent';
      if (switchToIntegrated && !background && driver === 'codex' && !previous.nativeId) {
        const context = await memory.getContext(contextStorage, options.contextId);
        previous.nativeId = await findCodexConversation(directory, context.name, options.id, [previous.startedAt, previous.endedAt])
          .catch(error => { console.warn('Codex conversation lookup:', error.message); });
      }
      if (!background && current?.exited) {
        clearTimeout(current.flushTimer);
        sessions.delete(options.id);
      }
      const start = () => launchSession({
        driver, contextId: options.contextId,
        mode: background ? 'background-subagent' : 'interactive',
        integrated: previous.integrated === true || switchToIntegrated,
        parentId: previous.parentId,
        prompt: background ? previous.task : '',
      }, directory, contextStorage, { previous, fresh: options.fresh === true, useProjectDirectory: options.canvas && options.useProjectDirectory });
      return background ? start : start();
    });
    const session = typeof reservation === 'function' ? await reservation() : reservation;
    await projectStore().setTerminalHidden?.(directory, session.id, false);
    if (announce) emit({ type: 'session-launched', session });
    emit({ type: 'session-opened', session, resumed: true });
    return session;
  }

  async function renameAgent(expected, contextId, id, value) {
    const title = normalizeCustomSessionTitle(value);
    if (!title) throw new Error(`Informe um título de até ${SESSION_TITLE_LIMIT} caracteres.`);
    const storage = selectedMemory(expected);
    await withMemory(storage, async () => {
      if (deletingSessions.has(id)) throw new Error('A sessão está sendo excluída.');
      const active = activeMemoryRuns.get(id);
      const current = active?.session ?? sessions.get(id);
      if (active?.storage === storage && active.contextId === contextId && active.rename) {
        await active.rename(title);
      } else {
        await memory.renameAgent(storage, contextId, id, title);
      }
      if (current?.contextStorage === storage && current.contextId === contextId && current.description) {
        current.description.customTitle = title;
      }
    });
    contextChanged();
  }

  /**
   * Exclui uma sessão. Com `includeSubagents`, cancela os subagentes na fila, encerra os ativos e
   * apaga registros e logs de todos os vinculados antes de excluir o orquestrador.
   */
  async function deleteAgent(expected, contextId, id, options = undefined) {
    const includeSubagents = options?.includeSubagents === true;
    if (!includeSubagents) {
      await deleteOneAgent(expected, contextId, id);
      return { deletedIds: [id] };
    }
    const storage = selectedMemory(expected);
    if (deletingSessions.has(id)) throw new Error('A sessão já está sendo excluída.');
    // Reserva o orquestrador antes de listar os filhos para que nenhum subagente novo seja lançado.
    deletingSessions.set(id, { storage, contextId });
    const deletedIds = [];
    try {
      const linkedIds = await collectLinkedSubagents(storage, contextId, id);
      cancelQueuedSubagents?.(id, linkedIds);
      const failures = [];
      for (const childId of linkedIds) {
        try {
          await deleteOneAgent(expected, contextId, childId);
          deletedIds.push(childId);
        } catch (error) {
          failures.push(error instanceof Error ? error.message : String(error));
        }
      }
      if (failures.length) {
        throw new Error(`Não foi possível excluir ${failures.length} subagente(s) vinculado(s): ${failures[0]}`);
      }
      await deleteOneAgent(expected, contextId, id, { reserved: true });
      deletedIds.push(id);
      return { deletedIds };
    } finally {
      deletingSessions.delete(id);
      contextChanged();
    }
  }

  async function collectLinkedSubagents(storage, contextId, parentId) {
    const ids = new Set(await memory.listLinkedAgentIds(storage, contextId, parentId));
    for (const live of [...sessions.values(), ...[...activeMemoryRuns.values()].map(run => run.session)]) {
      if (live?.parentId === parentId && live.contextStorage === storage && live.contextId === contextId) {
        const liveId = live.description?.id;
        if (liveId) ids.add(liveId);
      }
    }
    return [...ids];
  }

  async function deleteOneAgent(expected, contextId, id, { reserved = false } = {}) {
    const storage = selectedMemory(expected);
    const { current: session, record } = await withMemory(storage, async () => {
      if (!reserved && deletingSessions.has(id)) throw new Error('A sessão já está sendo excluída.');
      const saved = await memory.readAgent(storage, contextId, id);
      const current = activeMemoryRuns.get(id)?.session ?? sessions.get(id);
      if (current && (current.contextStorage !== storage || current.contextId !== contextId)) {
        throw new Error('A sessão não pertence a este contexto.');
      }
      deletingSessions.set(id, { storage, contextId });
      return { current, record: saved };
    });
    try {
      cronScheduler?.removeForParent(id);
      await stopSession(session);
      await session?.finished;
      if (session) session.discarded = true;
      const finalRecord = session ? { ...record, driver: session.driver ?? record.driver, agent: session.name ?? record.agent, usage: session.usage ?? record.usage } : record;
      await withMemory(storage, async () => {
        await telemetryHistory?.recordDeletedSession(finalRecord).catch(error => console.warn('Telemetry delete record:', error.message));
        await projectStore().forgetSession(expected, id);
        await memory.deleteAgent(storage, contextId, id);
        if (session && sessions.get(id) === session) {
          clearTimeout(session.flushTimer);
          sessions.delete(id);
        }
      });
      emit({ type: 'session-deleted', id, project: expected, contextId });
    } catch (error) {
      if (session) session.discarded = false;
      throw error;
    } finally {
      deletingSessions.delete(id);
      contextChanged();
    }
  }

  async function sendPrompt(id, text, attachments, workflowId, selections = [], options = undefined) {
    const force = options === true || options?.force === true;
    const workflowOptions = options && typeof options === 'object' ? options.workflow : undefined;
    const session = sessions.get(id);
    if (!session?.handoffQueue || session.exited || session.stopping) {
      throw new Error('O orquestrador integrado foi encerrado.');
    }
    if (workflowId !== undefined && force) {
      throw new Error('Não é possível forçar o envio junto com um workflow.');
    }
    const images = validateMessageImages(attachments);
    const hasWorkflow = workflowId !== undefined;
    if (typeof text !== 'string' || (!hasWorkflow && !text.trim() && !images.length) || text.length > 10000 || text.includes('\0')) {
      throw new Error('Informe uma mensagem com até 10.000 caracteres ou anexe uma imagem.');
    }
    const context = await memory.getContext(session.contextStorage, session.contextId, { sessionId: id });
    if (sessions.get(id) !== session || session.stopping || session.exited) {
      throw new Error('O orquestrador integrado foi encerrado.');
    }
    const instructions = await readProjectInstructions(session.workingDirectory || session.directory);
    const selectedSkills = resolveSkills(Array.isArray(selections) && selections.length ? await registry.load(session.directory) : [], selections);
    const requestText = text.trim() || (images.length ? 'Considere as imagens anexadas.' : '');
    const request = requestText ? buildSkillRequest(requestText, selectedSkills) : '';
    const cavemanMode = session.pty.state().cavemanMode ?? session.cavemanMode ?? DEFAULT_CAVEMAN_MODE;
    const buildPrompt = (task, step) => memory.buildContextPrompt(context, id, task, {
      instructions, limit: 16000, chatTools: step?.execution !== 'subagent', cavemanMode,
      ...(step?.execution === 'subagent'
        ? { parent: { id, name: session.name }, includeParentTask: false }
        : {}),
    });
    const message = memory.archiveOutput(text.trim());
    let workflow;
    if (workflowId !== undefined) {
      const definition = (await workflowStore.list()).find(item => item.id === workflowId);
      if (!definition) throw new Error('O workflow selecionado não existe mais.');
      const catalog = definition.steps.some(step => step.kind === 'skill') ? await registry.load(session.directory) : [];
      const orchestratorHistory = session.conversation ? session.conversation.history() : [];
      const previousRun = workflowOptions?.reusePrevious
        ? (session.pty.getWorkflow?.() ?? await memory.readWorkflow(session.contextStorage, session.contextId, id))
        : undefined;
      workflow = prepareWorkflow(definition, catalog, {
        request,
        message,
        images,
        buildPrompt,
        orchestratorHistory,
        mode: workflowOptions?.mode ?? 'full',
        startStepId: workflowOptions?.startStepId,
        stepPromptOverride: workflowOptions?.stepPrompt,
        reuseRun: previousRun,
      });
    }
    if (sessions.get(id) !== session || session.stopping || session.exited) {
      throw new Error('O orquestrador integrado foi encerrado.');
    }
    let messageId;
    if (workflow) session.pty.startWorkflow(workflow, { replace: Boolean(workflowOptions?.replaceUnfinished) });
    else {
      const buildTurn = (currentContext, currentInstructions) => memory.buildContextPromptWithMeta(currentContext, id, request, {
        instructions: currentInstructions, limit: 16000, chatTools: true,
        cavemanMode: session.pty.state().cavemanMode ?? cavemanMode, syncState: session.promptSync,
        handoffs: session.conversation.history().filter(entry => entry.kind === 'handoff' && !entry.delivered && !entry.automatic),
      });
      const preparePrompt = async () => buildTurn(
        await memory.getContext(session.contextStorage, session.contextId, { sessionId: id }),
        await readProjectInstructions(session.workingDirectory || session.directory),
      );
      const { prompt } = buildTurn(context, instructions);
      if (prompt.length > 16000 || prompt.includes('\0')) {
        throw new Error('Reduza o tamanho da mensagem, das skills ou do AGENTS.md para continuar.');
      }
      const imageLabel = images.length ? ` [${images.length} ${images.length === 1 ? 'imagem anexada' : 'imagens anexadas'}]` : '';
      const skills = selectedSkills.map(({ id: skillId, scope, name }) => ({ id: skillId, scope, name }));
      messageId = randomUUID();
      if (!session.pty.push(
        { id: messageId, prompt, preparePrompt, message, text, images, skills, label: '[Você] ' + message.replace(/\n/g, '\r\n') + imageLabel },
        force ? { force: true } : undefined,
      )) {
        throw new Error('A fila de mensagens do orquestrador está cheia.');
      }
    }
    if (!session.task && !session.title) {
      session.title = summarizeSessionTitle(message || 'Considere as imagens anexadas.') || undefined;
      await session.saveTitle(session.title).then(contextChanged, error => {
        console.warn('Session title:', error.message);
      });
    }
    return messageId;
  }

  function controlWorkflow(id, runId, action, confirmed) {
    const session = sessions.get(id);
    if (!session?.handoffQueue || session.exited || session.stopping) {
      throw new Error('Reabra o chat integrado para controlar o workflow.');
    }
    session.pty.controlWorkflow(runId, action, confirmed);
  }

  function interrupt(id) {
    const session = sessions.get(id);
    if (!session?.handoffQueue || session.exited || session.stopping) {
      throw new Error('O orquestrador integrado foi encerrado.');
    }
    session.pty.interrupt();
  }

  function stop(id) {
    return stopSession(sessions.get(id));
  }

  async function closeSession(id, options = {}) {
    if (!id) return;
    const session = sessions.get(id);
    const project = options.project || session?.directory || getProject();
    const contextId = options.contextId || session?.contextId;
    if (session) {
      await stopSession(session);
      await session.finished;
      if (sessions.get(id) === session) {
        clearTimeout(session.flushTimer);
        sessions.delete(id);
      }
    }
    if (project && options.hide !== false) {
      await projectStore().setTerminalHidden?.(project, id, true);
    }
    emit({
      type: 'session-closed',
      id,
      project,
      contextId,
      exitCode: session?.exitCode,
      ...(options.source ? { source: options.source } : {}),
    });
  }

  function removeMessage(id, messageId, recover) {
    const session = sessions.get(id);
    const draft = session?.handoffQueue && !session.stopping && !session.exited && session.pty.removeMessage(messageId);
    if (!draft) throw new Error('A mensagem já saiu da fila.');
    if (recover === true) return draft;
  }

  function forceMessage(id, messageId) {
    const session = sessions.get(id);
    const forced = session?.handoffQueue && !session.stopping && !session.exited && session.pty.forceMessage?.(messageId);
    if (!forced) throw new Error('A mensagem já saiu da fila.');
  }

  function decideApproval(expected, contextId, id, requestId, allowed, remember) {
    const storage = selectedMemory(expected);
    const session = sessions.get(id);
    if (!session?.conversation || session.contextStorage !== storage || session.contextId !== contextId
      || session.exited || session.stopping || !session.pty.decide(requestId, allowed, remember === true)) {
      throw new Error('Esta solicitação de permissão já não está disponível.');
    }
  }

  function setAutonomous(expected, contextId, id, enabled) {
    const storage = selectedMemory(expected);
    const session = sessions.get(id);
    const setter = session?.pty?.setAutonomous ?? session?.setAutonomous;
    if (!session?.conversation || session.contextStorage !== storage || session.contextId !== contextId
      || session.exited || session.stopping || typeof enabled !== 'boolean' || !setter?.call(session.pty ?? session, enabled)) {
      throw new Error('Esta sessão não está disponível para alterar o modo autônomo.');
    }
  }

  function setCavemanMode(expected, contextId, id, mode) {
    const storage = selectedMemory(expected);
    const session = sessions.get(id);
    const next = parseCavemanMode(mode);
    if (!session?.conversation || session.contextStorage !== storage || session.contextId !== contextId
      || session.exited || session.stopping || !session.pty.setCavemanMode?.(next)) {
      throw new Error('Esta sessão não está disponível para alterar o modo Caveman.');
    }
    session.cavemanMode = next;
  }

  function answerQuestion(expected, contextId, id, requestId, answers) {
    const storage = selectedMemory(expected);
    const session = sessions.get(id);
    if (!session?.conversation || session.contextStorage !== storage || session.contextId !== contextId
      || session.exited || session.stopping || !session.pty.answer(requestId, answers)) {
      throw new Error('A pergunta foi encerrada ou a resposta não é válida.');
    }
  }

  function refreshSessionLimits(expected, contextId, id) {
    const storage = selectedMemory(expected);
    const session = sessions.get(id);
    if (session?.contextStorage === storage && session.contextId === contextId) session.refreshLimits?.();
  }

  async function harnessModels(expected, driverId) {
    selectedMemory(expected);
    const driver = Object.hasOwn(drivers, driverId) ? drivers[driverId] : null;
    if (!driver) throw new Error('Harness inválido.');
    const binary = await driver.detectBinaryPath();
    return binary ? modelCatalog(driver, binary, expected) : [];
  }

  function changeSessionModel(expected, contextId, id, options) {
    const session = integratedSession(expected, contextId, id);
    const configuration = launchOptions(options, session.driver);
    return session.pty.changeModel(configuration, () => prepareSessionTransfer(session, id), session.saveModel);
  }

  async function changeSessionProvider(expected, contextId, id, providerId) {
    const session = integratedSession(expected, contextId, id);
    if (typeof providerId !== 'string' || !Object.hasOwn(drivers, providerId) || providerId === session.driver) {
      throw new Error('Selecione outro provedor disponível para esta conversa.');
    }
    const driver = drivers[providerId];
    const binary = await driver.detectBinaryPath();
    if (!binary) throw new Error(`Nenhuma instalação acessível de ${driver.displayName} foi encontrada.`);
    const target = { driver, command: binary, prefix: [] };
    if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(binary)) {
      const { command, commandArgs } = await driver.getNpmShimInvocation(binary, []);
      Object.assign(target, { command, prefix: commandArgs });
    }
    if (integratedSession(expected, contextId, id) !== session || session.driver === providerId) {
      throw new Error('A conversa já mudou de sessão ou provedor.');
    }
    await session.pty.changeProvider(target, () => prepareSessionTransfer(session, id),
      (settings, nativeId, usage, effective) => session.saveProvider(target, settings, nativeId, usage, effective));
  }

  function getSessionInfo(id) {
    const session = sessions.get(id);
    if (!session) return null;
    const state = session.handoffQueue && !session.exited ? session.pty.state() : {
      running: !session.exited, queued: 0, approvals: [], questions: [], autonomous: false,
      cavemanMode: session.cavemanMode ?? DEFAULT_CAVEMAN_MODE, pendingMessages: [],
    };
    const preview = session.handoffQueue && !session.exited ? session.pty.preview() : { drafts: [], tools: [] };
    return {
      id,
      driver: session.driver,
      name: session.name,
      mode: session.mode,
      integrated: Boolean(session.handoffQueue),
      project: session.directory,
      contextId: session.contextId,
      title: session.title,
      task: session.task,
      exited: session.exited,
      exitCode: session.exitCode,
      usage: session.usage,
      limits: session.limits,
      state,
      preview,
      history: session.conversation ? session.conversation.history() : [],
    };
  }

  function listLiveSessions(projectDir, contextId) {
    const list = [];
    for (const [id, session] of sessions.entries()) {
      if (projectDir && session.directory !== projectDir) continue;
      if (contextId && session.contextId !== contextId) continue;
      if (session.mode === 'background-subagent') continue;
      list.push(getSessionInfo(id));
    }
    return list;
  }

  async function listWorkflows() {
    return workflowStore.list();
  }

  async function listSkills(projectDir) {
    const loaded = await registry.load(projectDir);
    return loaded
      .filter(skill => Boolean(skill.instructions))
      .map(({ instructions, skillDirectory, ...skill }) => ({ ...skill, usable: true }));
  }

  async function gitStatus(directory) {
    if (!directory || !fs.existsSync(directory)) {
      return { available: false, error: 'Nenhum projeto selecionado.' };
    }
    try {
      const { stdout } = await execFileAsync('git', ['status', '--short', '--branch'], {
        cwd: directory,
        timeout: 5000,
        windowsHide: true,
      });
      const lines = stdout.replace(/\r\n/g, '\n').trimEnd().split('\n').filter(Boolean);
      const branchLine = lines[0]?.startsWith('## ') ? lines[0].slice(3) : '';
      const files = lines.slice(branchLine ? 1 : 0);
      return { available: true, branch: branchLine || '(desconhecida)', files, raw: stdout.trim() };
    } catch (error) {
      return { available: false, error: error?.stderr?.trim() || error?.message || 'Repositório git indisponível.' };
    }
  }

  async function persistPlanReview(storage, expectedProject, contextId, id, review) {
    const session = sessions.get(id);
    if (session?.savePlanReview && session.contextStorage === storage && session.contextId === contextId) {
      await session.savePlanReview(review);
    } else {
      await withMemory(storage, () => memory.savePlanReview(storage, contextId, id, review));
    }
    emit({ type: 'plan-review-updated', id, project: expectedProject, contextId, planReview: review });
    return review;
  }

  async function getPlanReview(expected, contextId, id) {
    const storage = selectedMemory(expected);
    return withMemory(storage, () => memory.readPlanReview(storage, contextId, id));
  }

  async function openPlanReview(expected, contextId, id, payload = {}) {
    const storage = selectedMemory(expected);
    const session = sessions.get(id);
    const workingDir = session?.workingDirectory || expected;
    const previousReview = await withMemory(storage, () => memory.readPlanReview(storage, contextId, id));
    const source = payload.source || 'chat';
    let documents = Array.isArray(payload.documents) ? payload.documents : [];
    let openspecChange = payload.openspecChange;
    let openspecChanges;
    let title = payload.title;

    if (source === 'openspec') {
      const loaded = await resolveOpenSpecChangeDocuments(workingDir, payload.changeName, { preferLatest: !payload.changeName });
      if (!loaded) throw new Error('Nenhuma mudança OpenSpec encontrada neste projeto.');
      documents = loaded.documents;
      openspecChange = loaded.openspecChange;
      title = title || `OpenSpec · ${loaded.openspecChange.changeName}`;
    } else if (source === 'workflow') {
      const preferOpenSpec = (payload.planSource ?? 'openspec') === 'openspec';
      let loaded = null;
      if (preferOpenSpec && payload.openspecBaseline !== undefined) {
        const changes = await resolveWorkflowOpenSpecDocuments(workingDir, { baseline: payload.openspecBaseline });
        if (changes.length) {
          openspecChanges = changes.map(change => change.openspecChange);
          loaded = {
            documents: changes.flatMap(change => change.documents),
            openspecChange: changes.length === 1 ? changes[0].openspecChange : undefined,
          };
        }
      } else if (preferOpenSpec) {
        loaded = await resolveOpenSpecChangeDocuments(workingDir, payload.changeName, { preferLatest: true });
      }
      if (loaded?.documents?.length) {
        documents = loaded.documents;
        openspecChange = loaded.openspecChange;
        if (typeof payload.markdown === 'string' && payload.markdown.trim()) {
          documents = [
            ...documents,
            { id: 'workflow:summary', name: 'resumo-agente.md', content: payload.markdown.trim() },
          ];
        }
      } else if (typeof payload.markdown === 'string' && payload.markdown.trim()) {
        documents = [{ id: 'workflow:plan', name: 'plano.md', content: payload.markdown.trim() }];
      }
      title = title || payload.workflowStepName || 'Planejamento do workflow';
    } else {
      if (typeof payload.markdown === 'string' && payload.markdown.trim()) {
        documents = [{ id: 'chat:plan', name: 'plano.md', content: payload.markdown.trim() }];
      }
      if (payload.changeName) {
        const loaded = await resolveOpenSpecChangeDocuments(workingDir, payload.changeName);
        if (loaded?.documents?.length) {
          documents = [...loaded.documents, ...documents];
          openspecChange = loaded.openspecChange;
        }
      }
      title = title || (openspecChange ? `OpenSpec · ${openspecChange.changeName}` : 'Plano do chat');
    }

    if (!documents.length) {
      throw new Error('Nenhum conteúdo de plano ou OpenSpec disponível para revisão.');
    }

    const review = createPlanReview({
      source,
      title,
      documents,
      openspecChange,
      openspecChanges,
      workflowRunId: payload.workflowRunId,
      workflowStepId: payload.workflowStepId,
      workflowStepName: payload.workflowStepName,
      defaultReviewSkill: payload.defaultReviewSkill,
      previousReview,
    });
    const saved = await persistPlanReview(storage, expected, contextId, id, review);
    if (payload.autoRunReviewSkill && payload.defaultReviewSkill) {
      void runPlanSkillReview(expected, contextId, id, { skill: payload.defaultReviewSkill })
        .catch(error => console.warn('Auto skill review:', error?.message || error));
    }
    return saved;
  }

  async function runPlanSkillReview(expected, contextId, id, options = {}) {
    const storage = selectedMemory(expected);
    const current = await withMemory(storage, () => memory.readPlanReview(storage, contextId, id));
    if (!current) throw new Error('Nenhuma revisão de plano aberta nesta sessão.');
    if (typeof runSkillReviewWorker !== 'function') {
      throw new Error('Execução de 2º review por skill não está disponível neste ambiente.');
    }
    if (current.status !== 'pending') throw new Error('A revisão desta especificação já foi encerrada.');
    const skillRef = options.skill;
    if (!skillRef?.id || !skillRef?.scope) {
      throw new Error('Selecione uma skill válida para executar o 2º review.');
    }
    const candidate = sessions.get(id);
    const session = candidate?.contextStorage === storage && candidate.contextId === contextId ? candidate : undefined;
    const archived = session ? undefined : await withMemory(storage, () => memory.readAgentRecord(storage, contextId, id));
    const workingDir = session?.workingDirectory || archived?.worktree?.path || expected;
    const catalog = await registry.load(expected);
    const resolved = resolveSkills(catalog, [skillRef]);
    const skillInstructions = buildSkillInstructions(
      resolved,
      'Use as instruções abaixo como critérios técnicos para executar o 2º review desta especificação.',
    );
    const skillName = resolved[0]?.name || skillRef.id;
    const providerId = options.provider || session?.driver || archived?.driver;
    const driver = Object.hasOwn(drivers, providerId) ? drivers[providerId] : null;
    if (!driver) throw new Error('Provedor inválido para executar o 2º review.');

    const entryId = randomUUID();
    const withRunning = startSkillReviewEntry(current, {
      id: entryId,
      skillId: skillRef.id,
      skillScope: skillRef.scope,
      skillName,
      provider: driver.id,
      providerName: driver.displayName,
    });
    const savedRunning = await persistPlanReview(storage, expected, contextId, id, withRunning);
    const prompt = buildSkillReviewPrompt(current, skillInstructions);
    const configuration = session?.pty?.state?.().configuration ?? {};

    const execute = async () => {
      let outcome;
      try {
        const workerOptions = {
          driverId: driver.id,
          cwd: workingDir,
          prompt,
          configuration,
        };
        let result = await runSkillReviewWorker(workerOptions);
        let report = readSkillReviewReport(result?.fullReport ?? result?.report);
        if (result?.exitCode === 0 && !report) {
          const latest = await withMemory(storage, () => memory.readPlanReview(storage, contextId, id));
          if (latest?.id !== current.id || latest.status !== 'pending' || !latest.skillReviews.some(item => item.id === entryId)) return;
          result = await runSkillReviewWorker({
            ...workerOptions,
            prompt: prompt + '\n\nA tentativa anterior não entregou o parecer. Analise os documentos e entregue agora o Markdown entre os marcadores exigidos.',
          });
          report = readSkillReviewReport(result?.fullReport ?? result?.report);
        }
        outcome = result?.exitCode === 0 && report
          ? { status: 'completed', content: report }
          : { status: 'failed', error: result?.error || (result?.exitCode === 0
            ? 'O provedor não entregou um parecer final após duas tentativas. Execute a revisão novamente ou selecione outra skill.'
            : `A execução do provedor falhou (código ${result?.exitCode ?? 1}).`) };
      } catch (error) {
        outcome = {
          status: 'failed',
          error: error instanceof Error ? error.message : String(error),
        };
      }
      const latest = await withMemory(storage, () => memory.readPlanReview(storage, contextId, id));
      if (latest?.id !== current.id || !latest.skillReviews.some(item => item.id === entryId)) return;
      await persistPlanReview(storage, expected, contextId, id, completeSkillReviewEntry(latest, entryId, outcome));
    };

    if (options.awaitCompletion) {
      await execute();
      return withMemory(storage, () => memory.readPlanReview(storage, contextId, id));
    }
    void execute();
    return savedRunning;
  }

  async function updatePlanReview(expected, contextId, id, action = {}) {
    const storage = selectedMemory(expected);
    const current = await withMemory(storage, () => memory.readPlanReview(storage, contextId, id));
    if (!current) throw new Error('Nenhuma revisão de plano aberta nesta sessão.');
    let next = current;
    if (action.type === 'add-comment') {
      next = addReviewComment(current, action);
    } else if (action.type === 'remove-comment') {
      next = removeReviewComment(current, action.commentId);
    } else if (action.type === 'set-task') {
      next = setTaskApproval(current, action.taskId, action.status);
    } else if (action.type === 'set-all-tasks') {
      next = setAllTasksApproval(current, action.status);
    } else if (action.type === 'set-note') {
      next = setGeneralNote(current, action.note);
    } else if (action.type === 'toggle-skill-review') {
      next = toggleSkillReviewInRevision(current, action.reviewId, action.include);
    } else if (action.type === 'remove-skill-review') {
      next = removeSkillReviewEntry(current, action.reviewId);
    } else if (action.type === 'reload-openspec' && (current.openspecChanges?.length || current.openspecChange?.changeName)) {
      const session = sessions.get(id);
      const workingDir = session?.workingDirectory || expected;
      const loaded = current.openspecChanges?.length
        ? await resolveWorkflowOpenSpecDocuments(workingDir, { paths: current.openspecChanges.map(change => change.relativePath) })
        : [await resolveOpenSpecChangeDocuments(workingDir, current.openspecChange.changeName)].filter(Boolean);
      if (loaded.length) {
        const openspecChanges = loaded.map(change => change.openspecChange);
        const documents = [...loaded.flatMap(change => change.documents), ...current.documents.filter(doc => !doc.id.startsWith('openspec:'))];
        next = createPlanReview({
          source: current.source,
          title: current.title,
          documents,
          openspecChange: loaded.length === 1 ? openspecChanges[0] : undefined,
          openspecChanges: current.openspecChanges ? openspecChanges : undefined,
          defaultReviewSkill: current.defaultReviewSkill,
          workflowRunId: current.workflowRunId,
          workflowStepId: current.workflowStepId,
          workflowStepName: current.workflowStepName,
          previousReview: current,
        });
        next.comments = current.comments.filter(comment => next.documents.some(doc => doc.id === comment.documentId
          && doc.blocks.some(block => block.id === comment.blockId)));
        next.generalNote = current.generalNote;
      }
    } else {
      throw new Error('Ação de atualização de revisão inválida.');
    }
    return persistPlanReview(storage, expected, contextId, id, next);
  }

  async function decidePlanReview(expected, contextId, id, options = {}) {
    const storage = selectedMemory(expected);
    const current = await withMemory(storage, () => memory.readPlanReview(storage, contextId, id));
    if (!current) throw new Error('Nenhuma revisão de plano aberta nesta sessão.');
    if ((options.reviewId && options.reviewId !== current.id) || current.status !== 'pending') {
      throw new Error('Esta revisão já mudou. Abra a revisão atual.');
    }
    const decision = options.decision;
    if ((decision === 'approve' || decision === 'revise') && current.skillReviews?.some(item => item.status === 'running')) {
      throw new Error('Aguarde o parecer final do 2º review antes de aprovar ou solicitar ajustes.');
    }
    const decidedBy = options.decidedBy === 'telegram' ? 'telegram' : 'desktop';
    let working = current;
    if (typeof options.note === 'string' && options.note.trim()) {
      const mergedNote = working.generalNote?.trim()
        ? `${working.generalNote.trim()}\n\n${options.note.trim()}`
        : options.note.trim();
      working = setGeneralNote(working, mergedNote);
    }

    const session = sessions.get(id);
    const liveIntegrated = Boolean(
      session && !session.exited && session.mode === 'interactive' && session.conversation
      && session.contextStorage === storage && session.contextId === contextId,
    );
    const activeWf = liveIntegrated ? session.pty.getWorkflow?.() : undefined;
    const isWorkflowReview = Boolean(
      working.workflowRunId && activeWf && activeWf.id === working.workflowRunId && activeWf.status === 'awaiting-review',
    );

    if (decision === 'cancel') {
      const finalized = finalizeReview(working, 'cancelled', decidedBy);
      await persistPlanReview(storage, expected, contextId, id, finalized);
      if (isWorkflowReview) {
        await session.pty.decideWorkflowPlanReview(working.workflowRunId, { action: 'cancel' });
      }
      return { review: finalized, dispatched: false };
    }

    if (decision === 'revise') {
      const hasRejected = Object.values(working.taskApprovals ?? {}).some(status => status === 'rejected');
      const hasIncludedSkillReview = (working.skillReviews ?? []).some(
        item => item.status === 'completed' && item.includeInRevision && item.content?.trim(),
      );
      if (!working.comments.length && !working.generalNote?.trim() && !hasRejected && !hasIncludedSkillReview) {
        throw new Error('Adicione ao menos um comentário, nota geral, parecer de 2º review ou marque uma tarefa para solicitar ajustes.');
      }
      const finalized = finalizeReview(working, 'changes-requested', decidedBy);
      const revisionPrompt = buildRevisionPrompt(finalized);
      await persistPlanReview(storage, expected, contextId, id, finalized);
      if (isWorkflowReview) {
        await session.pty.decideWorkflowPlanReview(working.workflowRunId, { action: 'revise', revisionPrompt });
        return { review: finalized, prompt: revisionPrompt, dispatched: true };
      }
      if (liveIntegrated) {
        await sendPrompt(id, revisionPrompt);
        return { review: finalized, prompt: revisionPrompt, dispatched: true };
      }
      return { review: finalized, prompt: revisionPrompt, dispatched: false };
    }

    if (decision === 'approve') {
      if (working.openspecChanges?.length > 1) {
        const firstOpenSpec = options.firstOpenSpec;
        if (!working.openspecChanges.some(change => change.relativePath === firstOpenSpec)) {
          throw new Error('Selecione qual especificação deve ser executada primeiro.');
        }
        working = { ...working, firstOpenSpec };
      }
      const finalized = finalizeReview(working, 'approved', decidedBy);
      await persistPlanReview(storage, expected, contextId, id, finalized);
      if (isWorkflowReview) {
        const report = buildApprovalPrompt(finalized, { forWorkflow: true });
        await session.pty.decideWorkflowPlanReview(working.workflowRunId, { action: 'approve', report, firstOpenSpec: finalized.firstOpenSpec });
        return { review: finalized, prompt: report, dispatched: true };
      }
      const prompt = buildApprovalPrompt(finalized, { forWorkflow: false });
      if (liveIntegrated && options.execute !== false) {
        await sendPrompt(id, prompt);
        return { review: finalized, prompt, dispatched: true };
      }
      return { review: finalized, prompt, dispatched: false };
    }

    throw new Error('Decisão de revisão inválida.');
  }

  function listCrons(parentId) {
    if (!cronScheduler || typeof parentId !== 'string' || !parentId.trim()) return [];
    return cronScheduler.listForParent(parentId.trim());
  }

  function createCron(parentId, input) {
    if (!cronScheduler) throw new Error('Agendador de crons indisponível.');
    const session = typeof parentId === 'string' ? sessions.get(parentId) : null;
    if (!session?.handoffQueue || session.exited || session.stopping || deletingSessions.has(parentId)) {
      throw new Error('O chat orquestrador precisa estar ativo para agendar uma cron.');
    }
    return cronScheduler.create({
      ...input,
      parentId,
      project: session.directory,
      contextId: session.contextId,
    });
  }

  function ensureOwnedCron(parentId, cronId) {
    if (!cronScheduler) throw new Error('Agendador de crons indisponível.');
    const job = cronScheduler.get(cronId);
    if (!job || job.parentId !== parentId) throw new Error('Cron não encontrada neste chat.');
    return job;
  }

  function pauseCron(parentId, cronId, paused) {
    ensureOwnedCron(parentId, cronId);
    return cronScheduler.pause(cronId, Boolean(paused));
  }

  function cancelCron(parentId, cronId) {
    ensureOwnedCron(parentId, cronId);
    return cronScheduler.cancel(cronId);
  }

  function runCronNow(parentId, cronId) {
    ensureOwnedCron(parentId, cronId);
    return cronScheduler.runNow(cronId);
  }

  return {
    emit,
    onEvent,
    contextChanged,
    getProject,
    snapshot,
    selectProject,
    listContexts,
    readContext,
    createContext,
    saveMemory,
    saveHandoff,
    readConversation,
    readConversationGit,
    readConversationPrDetails,
    createConversationPr,
    listCheckpoints,
    previewCheckpoint,
    restoreCheckpoint,
    launch,
    resumeAgent,
    renameAgent,
    deleteAgent,
    sendPrompt,
    controlWorkflow,
    getPlanReview,
    openPlanReview,
    updatePlanReview,
    runPlanSkillReview,
    decidePlanReview,
    interrupt,
    stop,
    closeSession,
    removeMessage,
    forceMessage,
    decideApproval,
    setAutonomous,
    setCavemanMode,
    answerQuestion,
    refreshSessionLimits,
    harnessModels,
    changeSessionModel,
    changeSessionProvider,
    getSessionInfo,
    listLiveSessions,
    listCrons,
    createCron,
    pauseCron,
    cancelCron,
    runCronNow,
    listWorkflows,
    listSkills,
    gitStatus,
    drivers,
  };
}

module.exports = { createSessionController };
