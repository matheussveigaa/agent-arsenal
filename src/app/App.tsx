import { SkillsLibrary } from '../features/skills/skills-library';
import { PageHeader, WorkspaceShell } from '../shared/ui/workspace';
import { MetricCard } from '../shared/ui/patterns';
import { ProviderIcon } from '../shared/ui/providers';
import { workspacePages, type WorkspacePage } from './workspace-pages';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { BookOpen, CheckCircle2, ChevronRight, Code2, Cpu, GitBranch, PanelLeftClose, PanelLeftOpen, Plus, RefreshCw, ShieldCheck, Square, TerminalSquare, X } from 'lucide-react';
import { AgentTree, ArchivedOutput, groupSessions, isSessionRunning, RenameSessionDialog, sessionTitle, type AgentSession as Session } from '../features/orchestrator/agents';
import { AgentCanvas } from '../features/orchestrator/agent-canvas';
import { nextAreaPoint, transferAreaMembers, type AreaRequest } from '../features/orchestrator/canvas-area-model';
import { canDelegateFromCanvas, canvasFolders, canvasHasChat, canvasId, canvasSessionInView, canvasSessions, placeCanvasNode, readCanvasLayout, reconcileCanvasAreaLinks, shellCanvasId, writeCanvasLayout,
  type CanvasLaunchKind, type CanvasOrigin, type CanvasPoint } from '../features/orchestrator/agent-canvas-model';
import { HiddenSessionsDialog } from '../features/terminal/hidden-sessions';
import { Projects, projectName, type ProjectItem } from '../features/projects/projects';
import { PlanReviewModal } from '../features/plan-review/plan-review';
import type { SpecProject } from '../features/specifications/specifications';
import { readShellDockMode, TerminalLayout, writeShellDockMode, type ShellDockMode } from '../features/terminal/terminal-layout';
import { ShellPanel } from '../features/terminal/shell-panel';
import { DockedShellTerminal } from '../features/terminal/shell-view';
import { isShellToggleShortcut } from '../features/terminal/shell-shortcuts';
import { TerminalSessions } from '../features/terminal/terminal-sessions';
import { TerminalUsage } from '../features/orchestrator/conversation-usage';
import { emptyComposerDraft, OrchestratorComposer, OrchestratorView, useConversation, type ChatPanel, type ChatSkillRef,
  type ComposerDraft, type SessionActivity } from '../features/orchestrator/orchestrator';
import { CronModal, useSessionCrons } from '../features/orchestrator/cron-modal';
import { CliDiagnostics, type CliDiagnostic } from '../features/orchestrator/cli-diagnostics';
import { useHarnessDetection, hasMissingHarness } from '../features/orchestrator/harness-detection';
import { useSessionDefaults, useSessionModels, type HarnessModel, type SessionModel } from '../features/orchestrator/session-models';
import { ContextFollowup, ContextSwitcher, HandoffEditor, MemoryLibrary, MemoryPanel, useContexts, type AgentArchive, type ContextMemory, type ContextSummary, type MemoryAction, type TrashItem } from '../features/contexts/contexts';
import { WorkflowEditor, WorkflowRunModal, workflowFromRun, type Workflow, type WorkflowGenerateTrigger, type WorkflowModalRunRequest } from '../features/workflows/workflows';
import { TelegramSettings } from '../features/telegram/telegram-settings';
import type { CodeFileRequest, GitOriginalResult, WorkspaceDirResult, WorkspaceEntry, WorkspaceFileResult } from '../features/code-viewer/code-viewer';
import { CodeViewer, LazyView, McpManager, Specifications, TelemetryView } from './lazy-views';
import { SessionWorktreeBar, WorktreesManagerModal } from '../features/worktrees/worktrees';
import { SidebarUpdateFooter, UpdateBanner, useUpdater } from '../features/updater/update-banner';
import { Button, CheckboxField, ConfirmDialog, EmptyState, ErrorAlert, LoadingOverlay, Modal, ProjectRequired, SearchField } from '../shared/ui/ui';
import { SubagentScopeFields } from '../shared/ui/subagent-scope';
import type { ArsenalApi, ArsenalEvent as Event, CodeFileTarget, Harness, LaunchOptions, PlanReview, ShellProfile, ShellSession, Skill, Snapshot, SubagentQueueState, SubagentScope, WorkflowGenerationPlanInput, WorktreeInspection } from '../../shared/ipc';
import { isWorkspaceSidebarShortcut, readWorkspaceSidebarHidden, writeWorkspaceSidebarHidden } from './workspace-navigation';

declare global {
  interface Window {
    arsenal: ArsenalApi;
  }
}
const empty: Snapshot = { project: null, harnesses: [], skills: [], openspecPath: null, projects: [], hiddenTerminals: [], selection: {} };
const brandIconUrl = new URL('../../resources/icon-512.png', import.meta.url).href;

import { DockedTerminal } from '../features/terminal/TerminalView';

const PROJECT_SWITCH_TIMEOUT_MS = 20000;

function SessionPanelData({ session, children }: {
  session?: Session;
  children(chat: ReturnType<typeof useConversation>, crons: ReturnType<typeof useSessionCrons>): React.ReactNode;
}) {
  const chat = useConversation(session?.integrated || session?.mode === 'background-subagent' || session?.driver === 'antigravity'
    ? session : undefined);
  const crons = useSessionCrons(session?.integrated && session.mode === 'interactive' && !session.archived && session.exitCode === undefined
    ? session.id : undefined);
  return children(chat, crons);
}

export function App() {
  const updater = useUpdater();
  const [snapshot, setSnapshot] = useState<Snapshot>(empty); const [page, setPage] = useState<WorkspacePage>('workspace');
  const activePage = workspacePages.find(item => item.id === page)!;
  const pageLayout = 'layout' in activePage ? activePage.layout : 'standard';
  const [sidebarHidden, setSidebarHidden] = useState(readWorkspaceSidebarHidden);
  const sidebarToggle = useRef<HTMLButtonElement>(null);
  useEffect(() => writeWorkspaceSidebarHidden(sidebarHidden), [sidebarHidden]);
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (!isWorkspaceSidebarShortcut(event)) return;
      event.preventDefault();
      if (document.activeElement?.closest('#workspace-sidebar')) sidebarToggle.current?.focus();
      setSidebarHidden(previous => !previous);
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
  const [codeRequest, setCodeRequest] = useState<CodeFileRequest | null>(null);
  const codeRequestIdRef = useRef(0);
  const [workflows, setWorkflows] = useState<Workflow[]>([]);
  const [workflowLoadError, setWorkflowLoadError] = useState('');
  const [workflowSelections, setWorkflowSelections] = useState<Record<string, string | undefined>>({});
  const [workflowModal, setWorkflowModal] = useState<{ sessionId: string; workflowId?: string } | null>(null);
  const [workflowGenerateTrigger, setWorkflowGenerateTrigger] = useState<WorkflowGenerateTrigger | null>(null);
  const [cronModalSessionId, setCronModalSessionId] = useState<string | null>(null);
  const [planReviewModal, setPlanReviewModal] = useState<{ sessionId: string; project: string; contextId: string; review: PlanReview; host?: Document } | null>(null);
  const autoOpenedReviewIds = useRef<Set<string>>(new Set());
  useEffect(() => window.arsenal.onEvent(event => {
    if (event.type !== 'plan-review-updated' || !event.id) return;
    const review = event.planReview ?? null;
    setPlanReviewModal(previous => {
      if (previous && previous.sessionId === event.id) {
        if (!review || review.status !== 'pending') return null;
        return { ...previous, review };
      }
      return previous;
    });
    if (review && review.source === 'workflow' && review.status === 'pending' && !autoOpenedReviewIds.current.has(review.id)) {
      autoOpenedReviewIds.current.add(review.id);
      if (event.project && event.contextId) {
        setPlanReviewModal({ sessionId: event.id, project: event.project, contextId: event.contextId, review });
      }
    }
  }), []);
  useEffect(() => { void window.arsenal.listWorkflows().then(setWorkflows).catch(error => setWorkflowLoadError(String(error))); }, []);
  const { driver, selectDriver: setDriver, preference, savePreference } = useSessionDefaults(snapshot.harnesses);
  const harnessDetection = useHarnessDetection(snapshot.harnesses, harnesses => setSnapshot(current => ({ ...current, harnesses })));
  const [sessions, setSessions] = useState<Session[]>([]); const [active, setActive] = useState(''); const [prompt, setPrompt] = useState(''); const [workspaceSubagent, setSubagent] = useState(false); const [busy, setBusy] = useState(false); const [error, setError] = useState(''); const [notices, setNotices] = useState<Record<string, boolean>>({});
  const [parentId, setParentId] = useState('');
  const [delegateModal, setDelegateModal] = useState(false);
  const [hiddenModal, setHiddenModal] = useState(false);
  const [terminalCollapsed, setTerminalCollapsed] = useState(false);
  const [shells, setShells] = useState<ShellSession[]>([]);
  const [shellProfiles, setShellProfiles] = useState<ShellProfile[]>([]);
  const [activeShellId, setActiveShellId] = useState<string>();
  const [dockMode, setDockMode] = useState<ShellDockMode>(readShellDockMode);
  const [canvasShellOpen, setCanvasShellOpen] = useState(false);
  const [pinnedShellIds, setPinnedShellIds] = useState<string[]>([]);
  const [shellCanvasTargets, setShellCanvasTargets] = useState<Record<string, HTMLDivElement>>({});
  const [shellDockBody, setShellDockBody] = useState<HTMLDivElement | null>(null);
  const mountShellCanvasTarget = useCallback((id: string, element: HTMLDivElement | null) => {
    setShellCanvasTargets(previous => {
      if (previous[id] === element || (!element && !previous[id])) return previous;
      const next = { ...previous };
      if (element) next[id] = element;
      else delete next[id];
      return next;
    });
  }, []);
  useEffect(() => writeShellDockMode(dockMode), [dockMode]);
  useEffect(() => {
    void window.arsenal.listShellProfiles().then(setShellProfiles).catch(() => {});
    void window.arsenal.listShells().then(items => {
      setShells(items);
      if (items[0]) setActiveShellId(previous => previous ?? items[0].id);
    }).catch(() => {});
  }, []);
  const [canvasView, setCanvasView] = useState('all');
  const [canvasSelection, setCanvasSelection] = useState('');
  const [canvasChats, setCanvasChats] = useState(new Map<string, { id: string; raw?: boolean }>());
  const [canvasForm, setCanvasForm] = useState<CanvasOrigin>();
  const retainedCanvasLaunch = useRef<{ preset: CanvasOrigin; prompt: string; parent: string }>();
  const subagent = canvasForm ? canvasForm.kind === 'subagent' : workspaceSubagent;
  const [canvasPending, setCanvasPending] = useState<CanvasOrigin & { id: string; starting: boolean }>();
  const [canvasReveal, setCanvasReveal] = useState<{ id: string; launch?: boolean; chat?: boolean }>();
  const [canvasAreaRequest, setCanvasAreaRequest] = useState<AreaRequest>();
  const [canvasRevision, setCanvasRevision] = useState(0);
  const [canvasNotice, setCanvasNotice] = useState('');
  const [canvasResumeFallback, setCanvasResumeFallback] = useState<{ session: Session; fresh: boolean; integrated: boolean }>();
  const canvasRequest = useRef<{ origin: CanvasOrigin; options: LaunchOptions }>();
  const canvasLaunching = useRef(false);
  const [canvasTargets, setCanvasTargets] = useState<Record<string, HTMLDivElement>>({});
  const canvasLocation = useRef({ page, project: snapshot.project, context: '', view: 'all' });
  const mountCanvasTerminal = useCallback((id: string, element: HTMLDivElement | null) => {
    setCanvasTargets(previous => {
      if (previous[id] === element || (!element && !previous[id])) return previous;
      const next = { ...previous };
      if (element) next[id] = element;
      else delete next[id];
      return next;
    });
  }, []);
  const [pendingPurge, setPendingPurge] = useState<{ sessions: Session[]; host: Document; error?: string }>();
  const [integrated, setIntegrated] = useState(true);
  const [isolateWorktree, setIsolateWorktree] = useState(false);
  const [subagentScope, setSubagentScope] = useState<SubagentScope>();
  const [worktreeBranch, setWorktreeBranch] = useState('');
  const [worktreeInspection, setWorktreeInspection] = useState<WorktreeInspection | null>(null);
  const [worktreesModal, setWorktreesModal] = useState(false);
  const [rawConversation, setRawConversation] = useState('');
  const [copiedHandoff, setCopiedHandoff] = useState('');
  const [skillsQuery, setSkillsQuery] = useState('');
  const contexts = useContexts(snapshot.project, setError);
  const [projectSwitch, setProjectSwitch] = useState<'idle' | 'pending' | 'loading'>('idle');
  const projectLoaded = useRef(false);
  useEffect(() => {
    if (projectSwitch !== 'loading') { projectLoaded.current = false; return; }
    // Espera o carregamento começar para o overlay não sumir antes de o novo projeto aparecer.
    if (contexts.loading) projectLoaded.current = true;
    else if (projectLoaded.current) setProjectSwitch('idle');
  }, [projectSwitch, contexts.loading]);
  useEffect(() => {
    if (projectSwitch !== 'loading') return;
    const timer = window.setTimeout(() => setProjectSwitch('idle'), PROJECT_SWITCH_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [projectSwitch]);
  const [selectedSkills, setSelectedSkills] = useState<Skill[]>([]);
  const sessionModels = useSessionModels({ workspace: snapshot.project, driver,
    binary: snapshot.harnesses.find(harness => harness.id === driver)?.path,
    visible: page === 'workspace' || Boolean(canvasForm), subagent, prompt, hasSkill: selectedSkills.length > 0,
    preference, savePreference });
  const taskInput = useRef<HTMLTextAreaElement>(null);
  const [initializing, setInitializing] = useState(false);
  const [activity, setActivity] = useState<Record<string, SessionActivity>>({});
  const [drafts, setDrafts] = useState<Record<string, ComposerDraft>>({});
  const [chatPanel, setChatPanel] = useState<{ id: string; panel: ChatPanel }>();
  const [handoffDraft, setHandoffDraft] = useState<{ id: string; text?: string }>();
  const [renameTarget, setRenameTarget] = useState<{ session: Session; host: Document }>();
  const [recoveringDraft, setRecoveringDraft] = useState<string>();
  const recoveringDraftRef = useRef<string>();
  const [pendingClose, setPendingClose] = useState<Session>();
  const [pendingMigration, setPendingMigration] = useState<Session>();
  const [pendingDelete, setPendingDelete] = useState<{ session: Session; host: Document; error?: string; includeSubagents?: boolean }>();
  const [deletedSessions, setDeletedSessions] = useState<Set<string>>(() => new Set());
  // O evento `exit` chega na hora; o registro salvo só é recarregado depois (com coalescência).
  // Até lá, sessões que já saíram não podem aparecer como em execução.
  const [exitedSessions, setExitedSessions] = useState<ReadonlyMap<string, number | undefined>>(() => new Map());
  const [subagentQueue, setSubagentQueue] = useState<SubagentQueueState>({ limit: 3, activeCount: 0, pendingCount: 0, active: [], pending: [] });
  useEffect(() => {
    const refresh = () => window.arsenal.snapshot().then(setSnapshot).catch(error => setError(String(error)));
    void refresh();
    void window.arsenal.subagentQueue?.().then(setSubagentQueue).catch(() => {});
    return window.arsenal.onEvent(event => {
      if (event.type === 'subagent-queue-changed' && event.queue) {
        setSubagentQueue(event.queue);
      }
      if (event.type === 'session-activity' && event.id && event.activity) {
        const { id, activity } = event;
        const changedAt = Date.now();
        setActivity(previous => ({ ...previous, [id]: { ...activity, changedAt } }));
      }
      if (event.type === 'workspace-changed') void refresh();
      if (event.type === 'session-launched' && event.session) {
        const session = event.session;
        setExitedSessions(previous => {
          if (!previous.has(session.id)) return previous;
          const next = new Map(previous);
          next.delete(session.id);
          return next;
        });
        setDeletedSessions(previous => {
          if (!previous.has(session.id)) return previous;
          const next = new Set(previous);
          next.delete(session.id);
          return next;
        });
        setSnapshot(previous => previous.project === session.project && previous.hiddenTerminals.includes(session.id)
          ? { ...previous, hiddenTerminals: previous.hiddenTerminals.filter(item => item !== session.id) }
          : previous);
        setSessions(previous => [...previous.filter(item => item.id !== session.id), session]);
      }
      if (event.type === 'session-closed' && event.id) {
        const { id, project } = event;
        window.arsenal.detach(id);
        setSessions(previous => previous.filter(item => item.id !== id));
        setActive(previous => previous === id ? '' : previous);
        setDrafts(previous => {
          if (!(id in previous)) return previous;
          const next = { ...previous };
          delete next[id];
          return next;
        });
        setNotices(previous => {
          if (!(id in previous)) return previous;
          const next = { ...previous };
          delete next[id];
          return next;
        });
        setPendingClose(previous => previous?.id === id ? undefined : previous);
        setPendingMigration(previous => previous?.id === id ? undefined : previous);
        setChatPanel(previous => previous?.id === id ? undefined : previous);
        setHandoffDraft(previous => previous?.id === id ? undefined : previous);
        setSnapshot(previous => {
          if (!project || previous.project !== project || previous.hiddenTerminals.includes(id)) return previous;
          return { ...previous, hiddenTerminals: [...previous.hiddenTerminals, id] };
        });
      }
      if (event.type === 'session-deleted' && event.id) {
        const { id, project } = event;
        setDeletedSessions(previous => previous.has(id) ? previous : new Set([...previous, id]));
        setSessions(previous => previous.filter(item => item.id !== id));
        setActive(previous => previous === id ? '' : previous);
        setDrafts(previous => {
          if (!(id in previous)) return previous;
          const next = { ...previous };
          delete next[id];
          return next;
        });
        setNotices(previous => {
          if (!(id in previous)) return previous;
          const next = { ...previous };
          delete next[id];
          return next;
        });
        setPendingClose(previous => previous?.id === id ? undefined : previous);
        setPendingMigration(previous => previous?.id === id ? undefined : previous);
        setPendingDelete(previous => previous?.session.id === id ? undefined : previous);
        setChatPanel(previous => previous?.id === id ? undefined : previous);
        setHandoffDraft(previous => previous?.id === id ? undefined : previous);
        setSnapshot(previous => {
          if (!project || previous.project !== project) return previous;
          const hasHidden = previous.hiddenTerminals.includes(id);
          const hasSelected = previous.selection.agentId === id;
          if (!hasHidden && !hasSelected) return previous;
          return {
            ...previous,
            hiddenTerminals: hasHidden ? previous.hiddenTerminals.filter(item => item !== id) : previous.hiddenTerminals,
            selection: hasSelected ? { ...previous.selection, agentId: undefined } : previous.selection,
          };
        });
      }
      if (event.type === 'session-provider' && event.provider) {
        const { id, provider } = event;
        setSessions(previous => previous.map(session => session.id === id ? { ...session, ...provider } : session));
      }
      if (event.type === 'exit' && event.id) {
        const { id, exitCode } = event;
        setExitedSessions(previous => new Map(previous).set(id, exitCode));
      }
      if (event.type === 'exit') setSessions(previous => previous.map(session => session.id === event.id ? { ...session, exitCode: event.exitCode } : session));
      if (event.type === 'notice' && event.id) setNotices(previous => ({ ...previous, [event.id!]: true }));
      if (event.type === 'session-error') setError(event.text || 'Falha de comunicação com o terminal.');
      if (event.type === 'shell-created' && event.shell) {
        const created = event.shell;
        setShells(previous => previous.some(item => item.id === created.id) ? previous : [...previous, created]);
        setActiveShellId(created.id);
      }
      if (event.type === 'shell-updated' && event.shell) {
        const updated = event.shell;
        setShells(previous => previous.map(item => item.id === updated.id ? updated : item));
      }
      if (event.type === 'shell-exit' && event.id) {
        setShells(previous => previous.map(item => item.id === event.id ? { ...item, exited: true, exitCode: event.exitCode } : item));
      }
      if (event.type === 'shell-closed' && event.id) {
        const closedId = event.id;
        setShells(previous => previous.filter(item => item.id !== closedId));
        setPinnedShellIds(previous => previous.filter(item => item !== closedId));
        setShellCanvasTargets(previous => {
          if (!previous[closedId]) return previous;
          const next = { ...previous };
          delete next[closedId];
          return next;
        });
      }
    });
  }, []);
  useEffect(() => {
    if (page !== 'workflows') return;
    let revision = 0;
    const refreshHarnesses = async () => {
      const requested = ++revision;
      try {
        const { harnesses } = await window.arsenal.snapshot();
        if (requested === revision) setSnapshot(current => ({ ...current, harnesses }));
      } catch (error) {
        if (requested === revision) setError(String(error));
      }
    };
    void refreshHarnesses();
    window.addEventListener('focus', refreshHarnesses);
    return () => {
      revision++;
      window.removeEventListener('focus', refreshHarnesses);
    };
  }, [page]);
  useEffect(() => {
    contexts.selectProject(snapshot.selection.contextId);
    setActive(snapshot.selection.agentId ?? '');
    setParentId('');
    setSubagent(false);
    setPrompt('');
    setSubagentScope(undefined);
    setIsolateWorktree(false);
    setWorktreeBranch('');
    setWorktreesModal(false);
    setCodeRequest(null);
    setSelectedSkills(previous => previous.filter(skill => skill.scope !== 'project'));
    if (!snapshot.project) {
      setWorktreeInspection(null);
      return;
    }
    let alive = true;
    void window.arsenal.inspectWorktrees(snapshot.project)
      .then(info => { if (alive) setWorktreeInspection(info); })
      .catch(() => { if (alive) setWorktreeInspection(null); });
    return () => { alive = false; };
  }, [snapshot.project]);

  function useSkill(skill: Skill) {
    setSelectedSkills(previous => previous.some(item => item.id === skill.id && item.scope === skill.scope) ? previous : [...previous, skill]);
    setPage('workspace');
    requestAnimationFrame(() => taskInput.current?.focus());
  }

  function openCodeFile(target: CodeFileTarget) {
    if (!snapshot.project || !target.path) return;
    setCodeRequest({ ...target, requestId: ++codeRequestIdRef.current });
    setPage('code');
  }

  async function updateProjects(action: () => Promise<Snapshot>, { overlayWhilePending = true } = {}) {
    setBusy(true);
    setError('');
    setProjectSwitch(overlayWhilePending ? 'pending' : 'idle');
    try {
      const next = await action();
      // O overlay só some depois que as sessões e os contextos do novo projeto terminarem de carregar.
      setProjectSwitch(next.project && next.project !== snapshot.project ? 'loading' : 'idle');
      setSnapshot(next);
    }
    catch (error) {
      setProjectSwitch('idle');
      setError(error instanceof Error ? error.message : String(error));
    }
    finally { setBusy(false); }
  }

  function remember(contextId: string, agentId?: string) {
    if (snapshot.project) void window.arsenal.rememberSelection(snapshot.project, contextId, agentId).catch(error => setError(String(error)));
  }

  function selectContext(id: string) {
    contexts.setSelected(id);
    setActive('');
    remember(id);
  }

  function selectAgent(id: string) {
    setPendingClose(undefined);
    setPendingMigration(undefined);
    setActive(id);
    remember(contexts.selected, id);
  }

  function updateDraft(id: string, update: (current: ComposerDraft) => ComposerDraft) {
    setDrafts(previous => {
      const value = update(previous[id] ?? emptyComposerDraft);
      const next = { ...previous };
      if (value.message || value.images.length || value.skills?.length) next[id] = value;
      else delete next[id];
      return next;
    });
  }

  async function setTerminalHidden(directory: string, id: string, hidden: boolean) {
    await window.arsenal.setTerminalHidden(directory, id, hidden);
    setSnapshot(previous => {
      if (previous.project !== directory) return previous;
      const ids = new Set(previous.hiddenTerminals);
      if (hidden) ids.add(id);
      else ids.delete(id);
      return { ...previous, hiddenTerminals: [...ids] };
    });
  }

  async function openFromHistory(id: string, stillSelected?: () => boolean) {
    if (!snapshot.project) return false;
    try {
      if (snapshot.hiddenTerminals.includes(id)) await setTerminalHidden(snapshot.project, id, false);
      if (stillSelected && !stillSelected()) return false;
      if (showCanvas) {
        const session = contextSessions.find(entry => entry.id === id);
        if (!session) return false;
        if (!canvasVisible.some(node => canvasId(node) === canvasId(session))) setCanvasView('all');
        setCanvasReveal({ id, chat: true });
        openCanvasConversation(session);
        return true;
      }
      selectAgent(id);
      setTerminalCollapsed(false);
      return true;
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
      return false;
    }
  }

  function selectCanvasSession(id: string) {
    setCanvasSelection(id);
  }

  function openCanvasConversation(session: Session) {
    selectCanvasSession(session.id);
    setCanvasChats(previous => new Map(previous).set(canvasId(session), { id: session.id }));
  }

  function closeCanvasConversation(session: Session) {
    setCanvasChats(previous => {
      const next = new Map(previous);
      next.delete(canvasId(session));
      return next;
    });
  }

  async function restoreHiddenSessions(ids: string[]) {
    if (!snapshot.project || !ids.length) return;
    const directory = snapshot.project;
    const idSet = new Set(ids);
    setClosing(previous => [...previous, ...ids]);
    const results = await Promise.allSettled(ids.map(id => setTerminalHidden(directory, id, false)));
    setClosing(previous => previous.filter(id => !idSet.has(id)));
    const failure = results.find(result => result.status === 'rejected');
    if (failure) setError(failure.reason instanceof Error ? failure.reason.message : String(failure.reason));
  }

  async function launch() {
    if (!snapshot.project || canvasLaunching.current) return;
    canvasLaunching.current = true;
    setBusy(true);
    setError('');
    try {
      const options: LaunchOptions = {
        driver,
        mode: subagent ? 'background-subagent' : 'interactive',
        integrated: !subagent && canvasForm?.kind !== 'terminal' && integrated,
        canvasRole: canvasForm?.kind === 'terminal' || canvasForm?.kind === 'orchestrator' ? canvasForm.kind : undefined,
        project: canvasForm?.project ?? snapshot.project,
        contextId: canvasForm?.context ?? contexts.selected,
        parentId: subagent ? selectedParent?.id : undefined,
        subagentScope: subagent ? subagentScope : undefined,
        allowQueued: subagent && !canvasForm,
        prompt,
        skills: selectedSkills.map(({ id, scope }) => ({ id, scope })),
        isolateWorktree: Boolean(isolateWorktree && worktreeInspection?.available && worktreeInspection.hasCommits),
        worktreeBranch: isolateWorktree && worktreeBranch.trim() ? worktreeBranch.trim() : undefined,
        ...sessionModels.value,
      };
      if (canvasForm && !canvasRequest.current) {
        canvasRequest.current = { origin: canvasForm, options: { ...options, canvasOperation: crypto.randomUUID() } };
      }
      const request = canvasForm ? canvasRequest.current : undefined;
      if (request?.options.canvasOperation) {
        setCanvasPending({ ...request.origin, id: request.options.canvasOperation, starting: true });
      }
      const session = await window.arsenal.launch(request?.options ?? options);
      if (session.queued) {
        setPrompt('');
        setSubagentScope(undefined);
        setWorktreeBranch('');
        setDelegateModal(false);
        setSelectedSkills([]);
        if (request) {
          canvasRequest.current = undefined;
          setCanvasPending(undefined);
          setCanvasForm(undefined);
          retainedCanvasLaunch.current = undefined;
          setCanvasNotice('Subagente adicionado à fila e iniciará assim que houver vaga ou liberação do escopo.');
        }
        return;
      }
      setDeletedSessions(previous => {
        if (!previous.has(session.id)) return previous;
        const next = new Set(previous);
        next.delete(session.id);
        return next;
      });
      setSnapshot(previous => previous.project === session.project && previous.hiddenTerminals.includes(session.id)
        ? { ...previous, hiddenTerminals: previous.hiddenTerminals.filter(item => item !== session.id) }
        : previous);
      if (!session.archived) setSessions(previous => [...previous.filter(item => item.id !== session.id), session]);
      if (request) {
        const { origin } = request;
        const stays = canvasLocation.current.page === 'canvas'
          && canvasLocation.current.project === origin.project && canvasLocation.current.context === origin.context
          && canvasLocation.current.view === origin.view;
        const destination = origin.view === 'all' || (origin.view === 'terminals' && session.canvasRole === 'terminal')
          || session.parentId === origin.view ? origin.view : 'all';
        const layout = readCanvasLayout(origin.project, origin.context, destination);
        const area = layout.areas?.find(entry => entry.id === origin.areaId);
        const parent = contextSessions.find(entry => entry.id === session.parentId);
        const parentKey = parent ? canvasId(parent) : session.parentId;
        const parentArea = layout.areas?.find(entry => parentKey && entry.members.includes(parentKey));
        const explicitArea = area && area.id !== parentArea?.id ? area : undefined;
        const id = canvasId(session);
        const positioned = placeCanvasNode(layout, id, explicitArea && !explicitArea.members.includes(id)
          ? nextAreaPoint(layout, explicitArea) : area ? undefined : origin.point);
        const saved = origin.point && !explicitArea && !parentArea
          ? { ...layout.nodes, [id]: positioned.nodes[id] } : layout.nodes;
        const placed = writeCanvasLayout(origin.project, origin.context, destination,
          reconcileCanvasAreaLinks(explicitArea ? transferAreaMembers(positioned, [id], explicitArea.id) : positioned,
            [...contextSessions.filter(entry => entry.id !== session.id), session], saved));
        if (canvasLocation.current.project === origin.project && canvasLocation.current.context === origin.context
          && (canvasLocation.current.view === destination || destination === 'all')) setCanvasRevision(value => value + 1);
        if (stays) {
          setCanvasView(destination);
          const chat = canvasHasChat(session);
          if (chat) openCanvasConversation(session);
          else selectCanvasSession(session.id);
          setChatPanel(undefined);
          setCanvasReveal({ id: session.id, launch: true, chat });
        }
        setCanvasNotice(!placed ? 'Sessão aberta. Não foi possível salvar a posição do nó.'
          : stays ? '' : `Sessão aberta em ${projectName(origin.project)} / ${origin.context}.`);
        canvasRequest.current = undefined;
        setCanvasPending(undefined);
        setCanvasForm(undefined);
        retainedCanvasLaunch.current = undefined;
      } else {
        setPendingClose(undefined);
        setPendingMigration(undefined);
        setChatPanel(undefined);
        setHandoffDraft(undefined);
        setRawConversation('');
        setHiddenModal(false);
        setActive(session.id);
        remember(session.contextId, session.id);
        setPage('workspace');
        setTerminalCollapsed(false);
      }
      setPrompt('');
      setSubagentScope(undefined);
      setWorktreeBranch('');
      setDelegateModal(false);
      setSelectedSkills([]);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes('[canvas-launch-failed]')) {
        canvasRequest.current = undefined;
        setCanvasPending(undefined);
      } else {
        setCanvasPending(pending => pending ? { ...pending, starting: false } : pending);
      }
      setError(message.replace('[canvas-launch-failed] ', ''));
    } finally {
      canvasLaunching.current = false;
      setBusy(false);
    }
  }
  const [closing, setClosing] = useState<string[]>([]);
  const usableSkills = useMemo(() => snapshot.skills.filter(skill => skill.usable), [snapshot.skills]);
  const projectSessions = useMemo(
    () => sessions.filter(session => session.project === snapshot.project),
    [sessions, snapshot.project],
  );
  const saved = useMemo(
    () => (contexts.memory?.agents ?? []).filter(agent => !deletedSessions.has(agent.id)),
    [contexts.memory?.agents, deletedSessions],
  );
  const openSessions = useMemo(() => {
    const savedById = new Map(saved.map(agent => [agent.id, agent]));
    return projectSessions.filter(session => session.contextId === contexts.selected)
      .map(session => {
        const entry = savedById.get(session.id);
        return { ...session, startedAt: session.startedAt ?? entry?.startedAt, endedAt: entry?.endedAt,
          title: entry?.title ?? session.title, customTitle: entry?.customTitle ?? session.customTitle,
          delivery: entry?.delivery, effective: entry?.effective, worktree: session.worktree ?? entry?.worktree };
      });
  }, [projectSessions, contexts.selected, saved]);
  const history = useMemo<Session[]>(() => {
    const openedIds = new Set(openSessions.map(session => session.id));
    const names = new Map(saved.map(agent => [agent.id, agent.agent]));
    return saved.filter(agent => !openedIds.has(agent.id)).map(agent => ({
      id: agent.id, canvasId: agent.canvasId, canvasRole: agent.canvasRole, startedAt: agent.startedAt, endedAt: agent.endedAt,
      driver: agent.driver ?? '', name: agent.agent, title: agent.title, customTitle: agent.customTitle,
      integrated: agent.integrated, delivery: agent.delivery,
      mode: agent.mode === 'background-subagent' ? 'background-subagent' : 'interactive',
      project: snapshot.project!, contextId: contexts.selected, task: agent.task, skillName: agent.skillName, model: agent.model, effort: agent.effort,
      effective: agent.effective,
      parentId: agent.parentId, parentName: agent.parentName ?? (agent.parentId ? names.get(agent.parentId) : undefined),
      exitCode: agent.exitCode ?? exitedSessions.get(agent.id), interrupted: agent.interrupted, archived: true, nativeResume: agent.nativeResume, workflowChild: agent.workflowChild,
      live: Boolean(agent.live) && !exitedSessions.has(agent.id),
      worktree: agent.worktree,
    }));
  }, [openSessions, saved, snapshot.project, contexts.selected, exitedSessions]);
  const contextSessions = useMemo(() => [...openSessions, ...history], [openSessions, history]);
  const allContextSessionGroups = useMemo(() => groupSessions(contextSessions), [contextSessions]);
  const hiddenTerminals = useMemo(() => new Set(snapshot.hiddenTerminals), [snapshot.hiddenTerminals]);
  const hiddenSessions = useMemo(
    () => contextSessions.filter(session => hiddenTerminals.has(session.id)),
    [contextSessions, hiddenTerminals],
  );
  useEffect(() => { if (hiddenModal && !hiddenSessions.length) setHiddenModal(false); }, [hiddenModal, hiddenSessions.length]);
  useEffect(() => {
    if (!copiedHandoff) return;
    const timer = window.setTimeout(() => setCopiedHandoff(''), 2000);
    return () => window.clearTimeout(timer);
  }, [copiedHandoff]);
  const visibleSessions = useMemo(
    () => contextSessions.filter(session => !hiddenTerminals.has(session.id)),
    [contextSessions, hiddenTerminals],
  );
  const sessionGroups = useMemo(() => groupSessions(visibleSessions), [visibleSessions]);
  const dockSession = visibleSessions.find(session => session.id === active)
    ?? visibleSessions.filter(session => !session.archived).at(-1) ?? visibleSessions[0];
  const showCanvas = pageLayout === 'canvas';
  const pinnedShellSet = useMemo(() => new Set(pinnedShellIds), [pinnedShellIds]);
  const pinnedShells = useMemo(() => shells.filter(shell => pinnedShellSet.has(shell.id)), [shells, pinnedShellSet]);
  const dockShells = useMemo(() => shells.filter(shell => !pinnedShellSet.has(shell.id)), [shells, pinnedShellSet]);
  const activeShellCount = useMemo(() => shells.filter(shell => !shell.exited).length, [shells]);
  const effectiveActiveShellId = dockShells.some(shell => shell.id === activeShellId) ? activeShellId : dockShells[0]?.id;

  async function openShell(options?: { profileId?: string; cwd?: string; pinToCanvas?: boolean; point?: CanvasPoint }) {
    try {
      const created = await window.arsenal.createShell({
        project: snapshot.project ?? undefined,
        cwd: options?.cwd ?? snapshot.project ?? undefined,
        profileId: options?.profileId,
      });
      setShells(previous => previous.some(item => item.id === created.id) ? previous : [...previous, created]);
      setActiveShellId(created.id);
      if (options?.pinToCanvas && showCanvas) {
        if (options.point && snapshot.project && contexts.selected) {
          const layout = readCanvasLayout(snapshot.project, contexts.selected, canvasView);
          writeCanvasLayout(snapshot.project, contexts.selected, canvasView, placeCanvasNode(layout, shellCanvasId(created.id), options.point));
          setCanvasRevision(revision => revision + 1);
        }
        setPinnedShellIds(previous => previous.includes(created.id) ? previous : [...previous, created.id]);
      } else if (showCanvas) {
        setCanvasShellOpen(true);
      } else {
        setTerminalCollapsed(false);
        if (dockMode === 'sessions') setDockMode('shell');
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  }

  function pinShellToCanvas(id: string) {
    setPinnedShellIds(previous => previous.includes(id) ? previous : [...previous, id]);
    const remaining = dockShells.filter(shell => shell.id !== id);
    if (activeShellId === id) setActiveShellId(remaining[0]?.id);
  }

  function unpinShellFromCanvas(id: string) {
    setPinnedShellIds(previous => previous.filter(item => item !== id));
    setActiveShellId(id);
    setCanvasShellOpen(true);
  }

  async function killShell(id: string) {
    try {
      await window.arsenal.killShell(id);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  }

  function toggleShellPanel() {
    if (showCanvas) {
      if (canvasShellOpen) {
        setCanvasShellOpen(false);
        document.querySelector<HTMLElement>('.agent-canvas-viewport')?.focus({ preventScroll: true });
      } else {
        setCanvasShellOpen(true);
        if (!dockShells.length) void openShell();
      }
      return;
    }
    if (!terminalCollapsed && dockMode !== 'sessions' && document.activeElement?.closest('.shell-terminal-host')) {
      setTerminalCollapsed(true);
      return;
    }
    setTerminalCollapsed(false);
    if (dockMode === 'sessions') setDockMode('shell');
    if (!dockShells.length) void openShell();
    else requestAnimationFrame(() => document.querySelector<HTMLElement>('.shell-panel .shell-terminal-host .xterm-helper-textarea')?.focus({ preventScroll: true }));
  }

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (!isShellToggleShortcut(event)) return;
      event.preventDefault();
      toggleShellPanel();
    }
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  });
  const showCode = pageLayout === 'editor';
  const hiddenCanvasIds = useMemo(() => new Set(hiddenSessions.map(canvasId)), [hiddenSessions]);
  const confirmedCanvasSessions = useMemo(() => contextSessions.filter(session => session.id !== canvasPending?.id),
    [contextSessions, canvasPending?.id]);
  const canvasGroups = useMemo(() => groupSessions(confirmedCanvasSessions), [confirmedCanvasSessions]);
  const canvasVisible = useMemo(() => canvasSessions(confirmedCanvasSessions, canvasGroups, canvasView)
    .filter(session => !hiddenCanvasIds.has(canvasId(session))), [confirmedCanvasSessions, canvasGroups, canvasView, hiddenCanvasIds]);
  const canvasSelected = canvasSessionInView(canvasSelection, visibleSessions, canvasVisible);
  const conversationsByNode = new Map(visibleSessions.flatMap(session =>
    canvasChats.get(canvasId(session))?.id === session.id ? [[canvasId(session), session] as const] : []));
  const current = showCanvas ? canvasSelected : dockSession;
  const orchestrators = useMemo(
    () => openSessions.filter(session => session.mode === 'interactive' && session.exitCode === undefined && !closing.includes(session.id)),
    [openSessions, closing],
  );
  const launchParents = canvasForm ? orchestrators.filter(session => session.canvasRole !== 'terminal') : orchestrators;
  const selectedParent = launchParents.find(session => session.id === parentId)
    ?? (canvasForm ? undefined : launchParents.find(session => session.id === (current?.parentId ?? current?.id)) ?? launchParents[0]);

  function delegate(id: string) {
    setParentId(id);
    setSubagent(true);
    requestAnimationFrame(() => taskInput.current?.focus());
  }
  const previousDelegation = useRef<string>();
  const launchButton = useRef<HTMLButtonElement>(null);
  function openDelegate(id: string, task = '') {
    if (showCanvas && snapshot.project) {
      openCanvasLaunch(undefined, id, task);
      return;
    }
    setParentId(id);
    setSubagent(true);
    if (task || previousDelegation.current !== id) setPrompt(task);
    previousDelegation.current = id;
    setError('');
    setDelegateModal(true);
  }
  const currentContext = contexts.groups.find(group => group.id === contexts.selected);
  useLayoutEffect(() => {
    const previous = canvasLocation.current;
    canvasLocation.current = { page, project: snapshot.project, context: contexts.selected, view: canvasView };
    if (previous.project !== snapshot.project || previous.context !== contexts.selected) {
      setCanvasView('all');
      setCanvasSelection('');
      setCanvasReveal(undefined);
      setCanvasAreaRequest(undefined);
      setCanvasChats(new Map());
    } else if (canvasSelection && !canvasSelected && !contexts.loading) {
      setCanvasSelection('');
    }
    if (deletedSessions.has(canvasView) && !canvasFolders(canvasGroups).some(group => group.id === canvasView)) {
      setCanvasView('all');
    }
  }, [page, snapshot.project, contexts.selected, contexts.loading, canvasView, canvasSelection, canvasSelected,
    deletedSessions, canvasGroups]);

  function openCanvasLaunch(point?: CanvasPoint, parent?: string, task = '', areaId?: string) {
    if (!snapshot.project || canvasLaunching.current) return;
    if (canvasRequest.current) {
      setCanvasForm(canvasRequest.current.origin);
      return;
    }
    const fixedParent = parent ?? (canvasView !== 'all' && canvasView !== 'terminals' ? canvasView : undefined);
    const saved = retainedCanvasLaunch.current;
    const retained = saved && saved.preset.project === snapshot.project && saved.preset.context === contexts.selected
      && saved.preset.view === canvasView && saved.preset.parent === fixedParent && saved.preset.areaId === areaId && !task ? saved : undefined;
    setCanvasForm({ project: snapshot.project, context: contexts.selected, view: canvasView, point, areaId,
      kind: retained?.preset.kind ?? (parent ? 'subagent' : 'orchestrator'), parent: fixedParent });
    setParentId(retained?.parent ?? fixedParent ?? '');
    setPrompt(retained?.prompt ?? task);
    setError('');
  }

  function dismissCanvasLaunch() {
    if (canvasForm) retainedCanvasLaunch.current = { preset: canvasForm, prompt, parent: parentId };
    setCanvasForm(undefined);
  }

  async function resume(session: Session, fresh: boolean, switchToIntegrated = false, useProjectDirectory = false) {
    setBusy(true);
    setError('');
    try {
      const reopened = await window.arsenal.resumeAgent({ project: session.project, contextId: session.contextId, id: session.id,
        fresh, integrated: switchToIntegrated, canvas: showCanvas, useProjectDirectory });
      setSessions(previous => [...previous.filter(item => item.id !== reopened.id), reopened]);
      setPendingClose(undefined);
      setPendingMigration(undefined);
      setChatPanel(undefined);
      setHandoffDraft(undefined);
      setRawConversation('');
      setActive(reopened.id);
      if (showCanvas) {
        setCanvasSelection(reopened.id);
        setCanvasChats(previous => {
          const key = canvasId(session);
          if (previous.get(key)?.id !== session.id) return previous;
          const next = new Map(previous);
          next.delete(key);
          return next.set(canvasId(reopened), { id: reopened.id });
        });
      }
      remember(reopened.contextId, reopened.id);
      setTerminalCollapsed(false);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes('[canvas-worktree]')) setCanvasResumeFallback({ session, fresh, integrated: switchToIntegrated });
      else setError(message);
    }
    finally { setBusy(false); }
  }

  async function recoverQueuedDraft(id: string, messageId: string) {
    const draft = drafts[id] ?? emptyComposerDraft;
    if (draft.message || draft.images.length || recoveringDraftRef.current) return;
    recoveringDraftRef.current = id;
    setRecoveringDraft(id);
    try {
      const recovered = await window.arsenal.recoverMessage(id, messageId);
      updateDraft(id, () => recovered);
    } finally {
      recoveringDraftRef.current = undefined;
      setRecoveringDraft(undefined);
    }
  }

  async function copyHandoff(session: Session) {
    try {
      await window.arsenal.copyHandoff(session.project, session.contextId, session.id);
      setCopiedHandoff(session.id);
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    }
  }

  async function initializeOpenSpec() {
    if (!snapshot.project) return;
    const project = snapshot.project;
    setInitializing(true);
    setError('');
    try {
      const result = await window.arsenal.initializeOpenSpec(project);
      setSnapshot(current => current.project === result.snapshot.project ? result.snapshot : current);
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    } finally {
      setInitializing(false);
    }
  }

  async function hideSession(session: Session) {
    try { await setTerminalHidden(session.project, session.id, true); }
    catch (error) { setError(error instanceof Error ? error.message : String(error)); }
  }

  async function hideCanvasNode(session: Session) {
    const targets = contextSessions.filter(entry => canvasId(entry) === canvasId(session));
    const results = await Promise.allSettled(targets.map(entry => setTerminalHidden(entry.project, entry.id, true)));
    const failure = results.find(result => result.status === 'rejected');
    if (failure) setError(failure.reason instanceof Error ? failure.reason.message : String(failure.reason));
  }

  function restoreCanvasNode(id: string) {
    if (!snapshot.project) return;
    const selected = hiddenSessions.find(session => session.id === id);
    if (selected) void restoreHiddenSessions(hiddenSessions.filter(session => canvasId(session) === canvasId(selected))
      .map(session => session.id));
  }

  async function closeSession(session: Session, hide = true) {
    const { id } = session;
    setClosing(previous => [...previous, id]);
    setError('');
    try {
      if (!session.archived) {
        if (session.exitCode === undefined) await window.arsenal.stop(id);
        window.arsenal.detach(id);
        updateDraft(id, () => emptyComposerDraft);
        setSessions(previous => previous.filter(item => item.id !== id));
      }
      if (hide) await setTerminalHidden(session.project, id, true);
      setNotices(previous => {
        const next = { ...previous };
        delete next[id];
        return next;
      });
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    } finally {
      setClosing(previous => previous.filter(item => item !== id));
    }
  }

  function requestDelete(session: Session, host: Document) {
    if (busy || closing.includes(session.id)) return;
    setPendingDelete({ session, host });
  }

  function removeDeletedSessions(targets: Session[]) {
    const ids = new Set(targets.map(item => item.id));
    const scopes = new Map<string, { project: string; context: string; members: string[] }>();
    for (const session of targets) {
      const member = canvasId(session);
      if (contextSessions.some(entry => entry.project === session.project && entry.contextId === session.contextId
        && canvasId(entry) === member && !ids.has(entry.id))) continue;
      const key = JSON.stringify([session.project, session.contextId]);
      const scope = scopes.get(key) ?? { project: session.project, context: session.contextId, members: [] };
      scope.members.push(member);
      scopes.set(key, scope);
    }
    for (const { project, context, members } of scopes.values()) {
      const layout = readCanvasLayout(project, context, 'all');
      if (!layout.areas?.some(area => area.members.some(member => members.includes(member)))
        && !layout.detached?.some(member => members.includes(member))) continue;
      const next = transferAreaMembers(layout, members);
      if (next.detached) next.detached = next.detached.filter(member => !members.includes(member));
      if (!writeCanvasLayout(project, context, 'all', next)) {
        setCanvasNotice('Sessão excluída. Não foi possível atualizar a área no Canvas.');
      } else if (canvasLocation.current.project === project && canvasLocation.current.context === context) {
        setCanvasRevision(value => value + 1);
      }
    }
    setDeletedSessions(previous => new Set([...previous, ...ids]));
    setSessions(previous => previous.filter(item => !ids.has(item.id)));
    setActive(previous => ids.has(previous) ? '' : previous);
    for (const item of targets) updateDraft(item.id, () => emptyComposerDraft);
    const project = targets[0]?.project;
    setSnapshot(previous => previous.project === project ? {
      ...previous,
      hiddenTerminals: previous.hiddenTerminals.filter(item => !ids.has(item)),
      selection: previous.selection.agentId && ids.has(previous.selection.agentId)
        ? { ...previous.selection, agentId: undefined } : previous.selection,
    } : previous);
  }

  async function deleteSession(session: Session, includeSubagents = false) {
    const { id } = session;
    setClosing(previous => [...previous, id]);
    try {
      const result = await window.arsenal.deleteAgent(session.project, session.contextId, id, includeSubagents ? { includeSubagents } : undefined);
      const deletedIds = new Set(result?.deletedIds ?? [id]);
      removeDeletedSessions([session, ...contextSessions.filter(item => item.id !== id && deletedIds.has(item.id))]);
      setPendingDelete(undefined);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setPendingDelete(previous => previous && { ...previous, error: message });
    } finally {
      setClosing(previous => previous.filter(item => item !== id));
    }
  }

  async function purgeHiddenSessions(targets: Session[]) {
    const ids = new Set(targets.map(item => item.id));
    setClosing(previous => [...previous, ...ids]);
    const results = await Promise.allSettled(targets.map(async item => window.arsenal.deleteAgent(item.project, item.contextId, item.id)));
    const deleted = targets.filter((_, index) => results[index].status === 'fulfilled');
    if (deleted.length) removeDeletedSessions(deleted);
    const failure = results.find(result => result.status === 'rejected');
    if (failure) {
      const error = failure.reason instanceof Error ? failure.reason.message : String(failure.reason);
      const failed = targets.filter((_, index) => results[index].status === 'rejected');
      setPendingPurge(previous => previous && { ...previous, sessions: failed, error });
    } else {
      setPendingPurge(undefined);
    }
    setClosing(previous => previous.filter(id => !ids.has(id)));
  }
  const hasUnavailableSkill = selectedSkills.some(skill => !usableSkills.some(item => item.id === skill.id && item.scope === skill.scope));
  const selectedHarnessAvailable = snapshot.harnesses.some(h => h.id === driver && h.path);
  const filteredUsableSkills = skillsQuery.trim()
    ? usableSkills.filter(skill => `${skill.name} ${skill.scope}`.toLocaleLowerCase('pt-BR').includes(skillsQuery.trim().toLocaleLowerCase('pt-BR')))
    : usableSkills;
  const canvasRetry = Boolean(canvasForm && canvasRequest.current);
  const canDelegateOnCanvas = canvasForm && canDelegateFromCanvas(canvasForm, launchParents.map(agent => agent.id));
  const launchDisabled = busy || (!canvasRetry && (!snapshot.project || !currentContext
    || (subagent && (!selectedParent || sessionModels.loading))
    || !selectedHarnessAvailable || hasUnavailableSkill || ((subagent || selectedSkills.length > 0) && !prompt.trim())));
  const launchDisabledReason = busy ? '' : !snapshot.project ? 'Selecione um projeto para continuar.'
    : !currentContext ? 'Selecione um contexto do projeto.'
    : !selectedHarnessAvailable ? (harnessDetection.verifying ? 'Verificando o CLI do provedor selecionado…'
      : 'O CLI do provedor selecionado não foi encontrado. Instale-o e use “Rechecar provedores”.')
    : subagent && !selectedParent ? 'Abra um orquestrador neste contexto para vincular um subagente.'
    : subagent && sessionModels.loading ? 'Consultando catálogo de modelos do provedor…'
    : hasUnavailableSkill ? 'Remova as skills indisponíveis para continuar.'
    : (subagent || selectedSkills.length > 0) && !prompt.trim()
      ? (subagent ? 'Descreva a tarefa para lançar o subagente.' : 'Descreva a tarefa para iniciar com skills selecionadas.')
    : '';
  const runningOrchestratorsCount = allContextSessionGroups.filter(group => group.root && isSessionRunning(group.root)).length;
  const runningSubagentsCount = allContextSessionGroups.flatMap(group => group.children).filter(isSessionRunning).length;
  const availableHarnesses = snapshot.harnesses.filter(item => item.path);

  const launchActions = <div className={delegateModal || canvasForm ? 'launch launch-actions launch-footer' : 'launch-actions'}>
    <Button ref={launchButton} variant="primary" size="normal" fullWidth busy={busy} disabled={launchDisabled} onClick={launch}>
      {busy ? <span className="loading-ring" aria-hidden="true"/> : <Plus size={17}/>} {busy ? (subagent ? 'Aguardando início...' : 'Iniciando...') : canvasRetry ? 'Consultar lançamento' : subagent ? 'Lançar subagente' : canvasForm?.kind === 'terminal' ? 'Abrir terminal' : 'Abrir orquestrador'}
    </Button>
    {launchDisabledReason && <p className="launch-blocked-hint" role="status">{launchDisabledReason}</p>}
  </div>;
  const launchForm = <section className="panel launch">
    <div className="panel-heading">
      <div>
        <div className="section-kicker">01 / NOVA SESSÃO</div>
        <h2>Inicie um agente</h2>
        {currentContext && <p className="terminal-context-name">Contexto: {currentContext.name}</p>}
      </div>
      <div className="icon-box"><Plus size={18}/></div>
    </div>
    <div className="harnesses-head">
      <label>PROVEDOR</label>
      {hasMissingHarness(snapshot.harnesses) && <button type="button" className="context-action harness-recheck" disabled={harnessDetection.verifying}
        onClick={() => void harnessDetection.recheck()}>
        <RefreshCw size={12} aria-hidden="true"/> {harnessDetection.verifying ? 'Verificando…' : 'Rechecar provedores'}
      </button>}
    </div>
    <div className="harnesses">
      {snapshot.harnesses.map(h => <button key={h.id} type="button" className={`harness ${driver === h.id ? 'chosen' : ''}`} aria-pressed={driver === h.id} onClick={() => setDriver(h.id)}>
        <ProviderIcon id={h.id} className={`harness-logo ${h.id}`}/>
        <span><strong>{h.name}</strong><small role="status"><i className={h.path ? 'available' : harnessDetection.verifying ? 'checking' : ''}/>{h.path ? 'Disponível' : harnessDetection.verifying ? 'Verificando…' : 'Não encontrado'}</small></span>
        {driver === h.id && <CheckCircle2 size={16}/>}
      </button>)}
    </div>
    <CliDiagnostics key={driver} driver={driver}/>
    <label>TIPO DE SESSÃO</label>
    {canvasForm ? <div className="switch flex-wrap" role="group" aria-label="Tipo de sessão">
      {([['terminal', 'Terminal'], ['orchestrator', 'Orquestrador'], ['subagent', 'Subagente']] satisfies [CanvasLaunchKind, string][]).map(([kind, label]) =>
        <button key={kind} type="button" className={canvasForm.kind === kind ? 'on' : ''}
          aria-pressed={canvasForm.kind === kind}
          title={kind === 'subagent' && !canDelegateOnCanvas ? 'Subagente exige um orquestrador ativo.' : undefined}
          disabled={busy || canvasRetry || (kind === 'subagent' && !canDelegateOnCanvas)}
          onClick={() => setCanvasForm(form => form && { ...form, kind })}>{label}</button>)}
    </div> : <div className="switch">
      <button type="button" disabled={delegateModal} className={!subagent ? 'on' : ''} onClick={() => setSubagent(false)}>Orquestrador</button>
      <button type="button" className={subagent ? 'on' : ''} onClick={() => setSubagent(true)}>Subagente</button>
    </div>}
    {subagent && <>
      <label htmlFor="parent-agent">ORQUESTRADOR</label>
      {launchParents.length ? <select id="parent-agent" className="session-skill" value={selectedParent?.id ?? ''} disabled={busy || Boolean(canvasForm?.parent)} onChange={event => setParentId(event.target.value)}>
        {canvasForm && <option value="">Selecione um orquestrador</option>}
        {launchParents.map(agent => <option key={agent.id} value={agent.id}>{agent.name} · {sessionTitle(agent)}</option>)}
      </select> : <p className="hint">Abra um orquestrador neste contexto para criar um subagente.</p>}
    </>}
    {!subagent && canvasForm?.kind !== 'terminal' && <div className="orchestrator-mode-box">
      <label className="orchestrator-mode">
        <span className="orchestrator-mode-label">Orquestrador integrado</span>
        <input type="checkbox" checked={integrated} disabled={busy} onChange={event => setIntegrated(event.target.checked)}/>
      </label>
      <p className="hint">{integrated ? 'Recebe repasses automaticamente e processa mensagens em fila.' : 'Terminal nativo com comandos do CLI e repasses disponíveis no histórico.'}</p>
    </div>}
    {snapshot.project && worktreeInspection?.available && <div className="worktree-launch-box">
      <label className="orchestrator-mode">
        <span className="orchestrator-mode-label">Isolar em Git worktree</span>
        <input type="checkbox" checked={isolateWorktree} disabled={busy || !worktreeInspection.hasCommits}
          onChange={event => setIsolateWorktree(event.target.checked)}/>
      </label>
      <p className="hint">{!worktreeInspection.hasCommits
        ? 'Faça pelo menos um commit inicial no repositório para habilitar worktrees.'
        : 'Cria uma pasta e branch isoladas para esta sessão sem conflitar com o workspace principal.'}</p>
      {isolateWorktree && worktreeInspection.hasCommits && <input type="text" className="worktree-branch-input" disabled={busy}
        placeholder="Nome da branch (opcional, padrão: arsenal/...)"
        aria-label="Nome da branch da worktree"
        value={worktreeBranch} onChange={event => setWorktreeBranch(event.target.value)}/>}
    </div>}
    {snapshot.project && <>
      <label htmlFor="session-task">{subagent || selectedSkills.length ? 'TAREFA' : 'TAREFA (OPCIONAL)'}</label>
      <textarea id="session-task" ref={taskInput} disabled={busy} placeholder="Descreva a tarefa da sessão..." value={prompt} onChange={e => setPrompt(e.target.value)}/>
    </>}
    {subagent && <details className="launch-disclosure">
      <summary>Escopo do subagente</summary>
      <fieldset className="launch-disclosure-body" disabled={busy}>
        <SubagentScopeFields value={subagentScope} onChange={setSubagentScope}/>
      </fieldset>
    </details>}
    <details className="launch-disclosure session-skills-disclosure" open={selectedSkills.length > 0 || undefined}>
      <summary>
        <span className="launch-disclosure-title">
          <ChevronRight size={14} className="launch-disclosure-chevron" aria-hidden="true"/>
          Skills (opcional)
        </span>
        <span className={'launch-disclosure-summary' + (selectedSkills.length ? ' has-value' : '')}>
          {selectedSkills.length
            ? `${selectedSkills.length} ${selectedSkills.length === 1 ? 'selecionada' : 'selecionadas'}`
            : usableSkills.length ? `${usableSkills.length} disponíveis` : 'Nenhuma disponível'}
        </span>
      </summary>
      <div className="launch-disclosure-body">
        <fieldset className="session-skills" disabled={busy}>
          <legend>SKILLS (OPCIONAL)</legend>
          <p>Selecione quantas precisar. As instruções seguem a ordem de seleção.</p>
          {selectedSkills.length > 0 && <div className="selected-skills-chips">
            {selectedSkills.map((skill, idx) => {
              const unavailable = !usableSkills.some(item => item.id === skill.id && item.scope === skill.scope);
              return <span key={`${skill.scope}:${skill.id}`} className={'skill-chip' + (unavailable ? ' unavailable' : '')}>
                <span>{idx + 1}. {skill.name}</span>
                <button type="button" disabled={busy} aria-label={`Remover skill ${skill.name}`}
                  onClick={() => setSelectedSkills(previous => previous.filter(item => item.id !== skill.id || item.scope !== skill.scope))}>
                  <X size={12} aria-hidden="true"/>
                </button>
              </span>;
            })}
          </div>}
          {usableSkills.length > 5 && <SearchField className="skills-filter" label="Filtrar skills"
            placeholder="Filtrar skills…" value={skillsQuery} onChange={setSkillsQuery}/>}
          {usableSkills.length > 0 || selectedSkills.length > 0 ? <div className="session-skills-list">
            {filteredUsableSkills.map(skill => {
              const position = selectedSkills.findIndex(item => item.id === skill.id && item.scope === skill.scope);
              return <label key={`${skill.scope}:${skill.id}`}><input type="checkbox" checked={position >= 0} onChange={() => setSelectedSkills(previous => position >= 0 ? previous.filter(item => item.id !== skill.id || item.scope !== skill.scope) : [...previous, skill])}/><span>{skill.name} ({skill.scope})</span>{position >= 0 && <small>{position + 1}</small>}</label>;
            })}
            {selectedSkills.filter(skill => !usableSkills.some(item => item.id === skill.id && item.scope === skill.scope)).map(skill => <label key={`${skill.scope}:${skill.id}`}><input type="checkbox" checked onChange={() => setSelectedSkills(previous => previous.filter(item => item.id !== skill.id || item.scope !== skill.scope))}/><span>{skill.name} (indisponível — remova para continuar)</span></label>)}
            {skillsQuery.trim() && filteredUsableSkills.length === 0 && <p className="hint">Nenhuma skill corresponde à busca.</p>}
          </div> : <p className="hint">Nenhuma skill utilizável disponível neste workspace.</p>}
        </fieldset>
      </div>
    </details>
    {sessionModels.fields(busy)}
    {!delegateModal && !canvasForm && launchActions}
  </section>;
  const contextSwitcher = snapshot.project && <ContextSwitcher key={snapshot.project} groups={contexts.groups} selected={contexts.selected}
    select={selectContext} create={async name => { const item = await contexts.create(name); if (item) { setActive(''); remember(item.id); } }}
    members={projectSessions}/>;
  function renderSessionPanel(current: Session | undefined, host: Document, embedded: boolean, dialogs?: React.ReactNode) {
    const hasConversation = current?.integrated || current?.mode === 'background-subagent';
    const hasComposer = Boolean(current?.integrated && current.mode === 'interactive' && !current.archived && current.exitCode === undefined);
    const hasTerminalUsage = !hasConversation && current?.driver === 'antigravity';
    const draft = current ? drafts[current.id] ?? emptyComposerDraft : emptyComposerDraft;
    const canRecoverDraft = !recoveringDraft && !draft.message && !draft.images.length;
    const resumable = contextSessions.filter(session => session.id !== current?.id && session.mode === 'interactive'
      && (session.archived ? session.nativeResume || (session.driver === 'codex' && !session.integrated) : session.exitCode === undefined));
    const unresolvedHandoffs = current?.mode === 'interactive'
      ? contextSessions.filter(session => session.parentId === current.id && (session.delivery === 'pending' || session.delivery === 'failed'))
      : [];
    const nextHandoff = unresolvedHandoffs[0];
    const rawVisible = !hasConversation || Boolean(current && (embedded ? canvasChats.get(canvasId(current))?.raw : rawConversation === current.id));
    return <SessionPanelData session={current}>{(chat, sessionCrons) => (
      <section className="terminal-panel">
        {current && handoffDraft?.id === current.id && <HandoffEditor key={'handoff-' + current.id} project={current.project}
          contextId={current.contextId} id={current.id} host={host} initialText={handoffDraft.text} close={() => setHandoffDraft(undefined)}/>}
        <div className="terminal-head">
          <div>
            <h2>Sessões <span>{sessionGroups.filter(group => group.root).length}</span></h2>
            {currentContext && <p className="terminal-context-name">{currentContext.name}</p>}
          </div>
          <div className="terminal-actions">
            {current?.delivery && <button type="button" onClick={() => void copyHandoff(current)}>
              {copiedHandoff === current.id ? 'Repasse copiado' : 'Copiar repasse'}
            </button>}
            {!showCanvas && current && !current.archived && <button disabled={closing.includes(current.id)} onClick={() => current.exitCode === undefined ? setPendingClose(current) : void closeSession(current)}>
              <Square size={13}/> {closing.includes(current.id) ? 'Encerrando...' : current.exitCode === undefined ? 'Encerrar' : 'Fechar terminal'}
            </button>}
            {current && !current.archived && !current.integrated && current.mode === 'interactive' && current.driver && <button
              disabled={busy || closing.includes(current.id)} onClick={() => setPendingMigration(current)}>Abrir no modo integrado</button>}
            {current?.archived && current.mode === 'interactive' && current.driver && <>
              {(current.nativeResume || (!showCanvas && current.driver === 'codex' && !current.integrated)) && <button disabled={busy} onClick={() => void resume(current, false)}>
                {current.nativeResume ? 'Retomar conversa' : 'Escolher conversa no Codex'}
              </button>}
              {!current.integrated && !showCanvas && <button disabled={busy} onClick={() => setPendingMigration(current)}>Retomar integrado</button>}
              {showCanvas && !current.nativeResume && <span className="hint">Histórico nativo indisponível para retomada.</span>}
              <button disabled={busy} onClick={() => void resume(current, true)}>Reabrir com memória</button>
            </>}
            {current?.archived && current.mode === 'background-subagent' && !current.workflowChild && current.driver && current.exitCode !== 0 && <>
              {current.nativeResume && <button disabled={busy || !orchestrators.some(agent => agent.id === current.parentId)} onClick={() => void resume(current, false)}>Retomar subagente</button>}
              <button disabled={busy || !orchestrators.some(agent => agent.id === current.parentId)} onClick={() => void resume(current, true)}>Reexecutar tarefa</button>
            </>}
            {!showCanvas && current && <button type="button" disabled={closing.includes(current.id)}
              onClick={event => setRenameTarget({ session: current, host: event.currentTarget.ownerDocument })}>Renomear sessão</button>}
            {current && <button type="button" onClick={() => setHandoffDraft({ id: current.id })}>Editar repasse</button>}
          </div>
        </div>
        {dialogs}
        {current && nextHandoff && <div className="terminal-handoff" role="status">
          <span>{unresolvedHandoffs.length === 1 ? '1 repasse disponível' : unresolvedHandoffs.length + ' repasses disponíveis'}</span>
          <button className="context-action" type="button" onClick={() => void openFromHistory(nextHandoff.id)}>Ver repasse</button>
          <button className="context-action" type="button" onClick={() => void copyHandoff(nextHandoff)}>
            {copiedHandoff === nextHandoff.id ? 'Repasse copiado' : 'Copiar repasse'}
          </button>
        </div>}
        {current?.worktree && <SessionWorktreeBar project={current.project} worktree={current.worktree} host={host.body.ownerDocument}
          onOpenEmbeddedTerminal={cwd => openShell({ cwd })}/>}
        {current && !current.archived && notices[current.id] && <div className="notice"><ShieldCheck size={15}/>Confira a possível solicitação de permissão no terminal.<button aria-label="Dispensar aviso" onClick={() => setNotices(previous => ({ ...previous, [current.id]: false }))}><X size={14}/></button></div>}
        {hasTerminalUsage && <TerminalUsage total={chat?.conversation?.usage?.total}/>}
        <div className={'terminal-body' + (hasConversation ? ' has-conversation' : '')}>
          {!embedded && sessions.map(session => <DockedTerminal key={session.terminalKey ?? session.id} session={session}
            target={showCanvas ? canvasTargets[session.id] : undefined} canvas={showCanvas}
            active={!showCanvas && rawVisible && !current?.archived && session.id === current?.id} host={host}/>)}
          {current?.archived && rawVisible && <ArchivedOutput key={current.id} session={current}/>}
          {current && hasConversation && <OrchestratorView key={'conversation-' + (current.terminalKey ?? current.id)} session={current}
            hasComposer={hasComposer}
            host={host.body.ownerDocument}
            onOpenSubagent={subagentId => void openFromHistory(subagentId)}
            queuedSubagents={current.mode === 'interactive'
              ? subagentQueue.pending.filter(item => item.parentId === current.id)
              : []}
            queueLimit={subagentQueue.limit}
            onCancelQueuedSubagent={queuedId => void window.arsenal.cancelQueuedSubagent(queuedId).catch(failure => setError(failure instanceof Error ? failure.message : String(failure)))}
            prepareHandoff={text => setHandoffDraft({ id: current.id, text })}
            conversation={chat?.conversation} error={chat?.error} raw={rawVisible} showRaw={value => {
              if (showCanvas && value && !current.archived) {
                const terminal = canvasTargets[current.id];
                selectCanvasSession(current.id);
                closeCanvasConversation(current);
                requestAnimationFrame(() => terminal?.querySelector<HTMLElement>('.xterm-helper-textarea')?.focus({ preventScroll: true }));
              } else if (embedded) {
                setCanvasChats(previous => new Map(previous).set(canvasId(current), { id: current.id, raw: value }));
              } else setRawConversation(value ? current.id : '');
            }}
            panel={chatPanel?.id === current.id ? chatPanel.panel : undefined} closePanel={() => setChatPanel(previous => previous?.id === current.id ? undefined : previous)}
            openPr={() => setChatPanel({ id: current.id, panel: 'pr' })}
            onInsertPrDraft={hasComposer ? text => {
              const message = [draft.message, text].filter(Boolean).join('\n\n');
              if (message.length > 10000) throw new Error('O rascunho com o feedback ultrapassa 10.000 caracteres.');
              updateDraft(current.id, previous => ({ ...previous, message }));
            } : undefined}
            onSendPrFeedback={hasComposer ? text => window.arsenal.sendPrompt(current.id, text) : undefined}
            onOpenWorkflowVisual={() => setWorkflowModal({ sessionId: current.id })}
            onOpenCodeFile={openCodeFile}
            onReviewMessage={text => {
              void window.arsenal.openPlanReview(current.project, current.contextId, current.id, {
                source: 'chat',
                markdown: text,
              }).then(review => {
                setPlanReviewModal({ sessionId: current.id, project: current.project, contextId: current.contextId, review, host });
              }).catch(failure => setError(failure instanceof Error ? failure.message : String(failure)));
            }}
            onOpenPlanReview={() => {
              const review = chat?.conversation?.planReview;
              if (review) {
                setPlanReviewModal({ sessionId: current.id, project: current.project, contextId: current.contextId, review, host });
              } else {
                void window.arsenal.getPlanReview(current.project, current.contextId, current.id).then(loaded => {
                  if (loaded) setPlanReviewModal({ sessionId: current.id, project: current.project, contextId: current.contextId, review: loaded, host });
                }).catch(failure => setError(failure instanceof Error ? failure.message : String(failure)));
              }
            }}
            onQuickApprovePlanReview={() => {
              void window.arsenal.decidePlanReview(current.project, current.contextId, current.id, { decision: 'approve' })
                .catch(failure => setError(failure instanceof Error ? failure.message : String(failure)));
            }}
            resumable={resumable} resume={id => {
              const session = resumable.find(item => item.id === id);
              if (!session || busy) return;
              setChatPanel(undefined);
              if (session.archived) void resume(session, false, !session.integrated);
              else void openFromHistory(id);
            }} canRecover={canRecoverDraft} recover={messageId => recoverQueuedDraft(current.id, messageId)}/>}
          {!current && <EmptyState title="Pronto para começar" className="terminal-empty" density="plain"
            icon={<TerminalSquare size={22}/>} action={snapshot.project && <Button variant="primary" onClick={() => {
              setPage('workspace');
              requestAnimationFrame(() => {
                const launch = launchButton.current?.closest('.launch') as HTMLElement | null;
                launch?.scrollIntoView({ block: 'nearest' });
                if (launchButton.current?.disabled) launch?.querySelector<HTMLElement>('button, input, textarea')?.focus();
                else launchButton.current?.focus();
              });
            }}>Iniciar sessão</Button>}>
            {snapshot.project ? 'As sessões deste contexto aparecem aqui.' : 'Selecione um projeto para iniciar uma sessão.'}
          </EmptyState>}
        </div>
        {current?.archived && current.mode === 'background-subagent' && current.exitCode !== 0 && !orchestrators.some(agent => agent.id === current.parentId)
          && <div className="terminal-footer">Reabra o orquestrador original para retomar este subagente.</div>}
        {current?.mode === 'interactive' && !current.archived && current.exitCode === undefined && (current.integrated
          ? <OrchestratorComposer key={current.id} session={current} conversation={chat?.conversation} draft={draft}
            modelOpen={chatPanel?.id === current.id && chatPanel.panel === 'model'} closePanel={() => setChatPanel(previous => previous?.id === current.id ? undefined : previous)}
            updateDraft={update => updateDraft(current.id, update)} delegate={task => openDelegate(current.id, task)}
            openPanel={panel => setChatPanel({ id: current.id, panel })} entries={chat?.conversation?.entries ?? []}
            running={activity[current.id]?.running ?? chat?.conversation?.running ?? false} recovering={recoveringDraft === current.id}
            autonomous={Boolean(chat?.conversation?.autonomous)}
            cavemanMode={chat?.conversation?.cavemanMode ?? 'ultra'}
            provider={current.driver}
            providers={snapshot.harnesses.filter(item => item.path || item.id === current.driver)}
            changingModel={Boolean(chat?.conversation?.changingModel)} changingProvider={Boolean(chat?.conversation?.changingProvider)}
            skills={usableSkills}
            workflows={workflows} workflow={workflows.find(item => item.id === workflowSelections[current.id])?.id}
            selectWorkflow={id => setWorkflowSelections(previous => ({ ...previous, [current.id]: id }))}
            onOpenWorkflowVisual={() => setWorkflowModal({ sessionId: current.id, workflowId: workflowSelections[current.id] })}
            onOpenCodeFile={openCodeFile}
            onOpenMcpManager={() => setPage('mcp')}
            cronActiveCount={sessionCrons.activeCount}
            cronRunningCount={sessionCrons.runningCount}
            onOpenCrons={() => setCronModalSessionId(current.id)}/>
          : <ContextFollowup key={current.id} sessionId={current.id}/>)}
        {!current?.integrated && <div className="terminal-footer terminal-status-footer">
          {current?.mode === 'background-subagent' && (isSessionRunning(current) || chat?.conversation?.running)
            ? <>
                <label className="autonomous-chat-toggle">
                  <input type="checkbox" checked={Boolean(chat?.conversation?.autonomous)}
                    onChange={event => void window.arsenal.setAutonomous(current.project, current.contextId, current.id, event.target.checked)
                      .catch(failure => setError(failure instanceof Error ? failure.message : String(failure)))}/>
                  <span><ShieldCheck size={14}/> Modo autônomo no subagente</span>
                </label>
                <span>SAÍDA DO SUBAGENTE</span>
              </>
            : <><span><ShieldCheck size={14}/> As permissões são controladas pelo CLI.</span><span>{current?.archived ? 'HISTÓRICO LOCAL' : current?.mode === 'background-subagent' ? 'SAÍDA DO SUBAGENTE' : 'PTY · LOCAL'}</span></>}
        </div>}
        {cronModalSessionId && current && cronModalSessionId === current.id && (
          <CronModal
            sessionId={current.id}
            host={host.body.ownerDocument}
            sessionLabel={sessionTitle(current)}
            crons={sessionCrons.crons}
            onClose={() => setCronModalSessionId(null)}
            onOpenSubagent={subagentId => {
              setCronModalSessionId(null);
              selectAgent(subagentId);
            }}
            onChanged={() => void sessionCrons.reload()}
          />
        )}
        {workflowModal && current && workflowModal.sessionId === current.id && (() => {
          const activeRun = chat?.conversation?.workflow;
          const modalWorkflow = workflowModal.workflowId
            ? workflows.find(item => item.id === workflowModal.workflowId)
            : (activeRun ? workflowFromRun(activeRun, workflows) : undefined);
          if (!modalWorkflow) return null;
          const canRunFromModal = Boolean(current.mode === 'interactive' && current.integrated && !current.archived && current.exitCode === undefined);
          const editableRun = Boolean(!current.archived && current.exitCode === undefined && !(activity[current.id]?.running ?? chat?.conversation?.running));
          async function runStepFromModal(request: WorkflowModalRunRequest) {
            await window.arsenal.sendPrompt(
              current!.id,
              request.message,
              draft.images,
              request.workflowId,
              draft.skills,
              {
                workflow: {
                  mode: request.mode,
                  startStepId: request.startStepId,
                  stepPrompt: request.stepPrompt,
                  reusePrevious: request.reusePrevious,
                  replaceUnfinished: request.replaceUnfinished,
                },
              },
            );
            setWorkflowSelections(previous => ({ ...previous, [current!.id]: undefined }));
            updateDraft(current!.id, currentDraft => ({
              message: currentDraft.message === draft.message ? '' : currentDraft.message,
              images: currentDraft.images === draft.images ? [] : currentDraft.images,
              skills: currentDraft.skills === draft.skills ? undefined : currentDraft.skills,
            }));
            setWorkflowModal({ sessionId: current!.id });
          }
          return <WorkflowRunModal
            sessionId={current.id}
            host={host}
            workflow={modalWorkflow}
            run={activeRun}
            skills={snapshot.skills}
            harnesses={snapshot.harnesses}
            initialPrompt={draft.message}
            canRun={canRunFromModal}
            editable={editableRun}
            onClose={() => setWorkflowModal(null)}
            onRunStep={runStepFromModal}
          />;
        })()}
      </section>
    )}</SessionPanelData>;
  }

  const sidebarLabel = sidebarHidden ? 'Mostrar menu principal' : 'Ocultar menu principal';
  return <WorkspaceShell sidebar={<aside id="workspace-sidebar" className="sidebar" hidden={sidebarHidden}><div className="brand"><img className="brand-icon" src={brandIconUrl} alt=""/><div><strong>agent arsenal</strong><span>WORKSPACE</span></div></div><div className="side-label">ESPAÇO DE TRABALHO</div><nav className="workspace-nav" aria-label="Espaço de trabalho">
    {workspacePages.map(({ id, label, Icon }) => <button key={id} type="button" className={page === id ? 'selected' : ''}
      aria-current={page === id ? 'page' : undefined} onClick={() => setPage(id)}><Icon size={18} aria-hidden="true"/> {label}
      {id === 'skills' && <small>{snapshot.skills.length}</small>}
    </button>)}
  </nav><SidebarUpdateFooter updater={updater}/></aside>} toolbar={<><div className="workspace-heading">
    <button ref={sidebarToggle} type="button" className="ui-secondary ui-icon-button workspace-sidebar-toggle"
      aria-controls="workspace-sidebar" aria-expanded={!sidebarHidden} aria-keyshortcuts="Control+B" aria-label={sidebarLabel}
      title={`${sidebarLabel} (Ctrl+B)`} onClick={() => setSidebarHidden(previous => !previous)}>
      {sidebarHidden ? <PanelLeftOpen size={17} aria-hidden="true"/> : <PanelLeftClose size={17} aria-hidden="true"/>}
    </button>
    <div className="breadcrumb">WORKSPACE <span>/</span> {activePage.label.toLocaleUpperCase('pt-BR')}</div>
  </div><div className="workspace-topbar-actions" data-sidebar-hidden={sidebarHidden || undefined}>
    <Button variant="secondary" size="compact" title="Terminal (Ctrl+`)" onClick={() => toggleShellPanel()}>
      <TerminalSquare size={14} aria-hidden="true"/> Terminal{activeShellCount > 0 ? ` (${activeShellCount})` : ''}
    </Button>
    <SidebarUpdateFooter updater={updater} compact/>
    <Projects items={snapshot.projects} selected={snapshot.project} busy={busy}
    select={directory => void updateProjects(() => window.arsenal.selectProject(directory))}
    add={() => void updateProjects(() => window.arsenal.chooseProject(), { overlayWhilePending: false })}
    remove={directory => void updateProjects(() => window.arsenal.removeProject(directory))}/></div></>}
    beforePanes={<UpdateBanner updater={updater}/>}>
  <div className={'workspace-panes' + (showCanvas ? ' canvas-mode' : '')}><div className={`workspace-scroll ${showCode ? 'code-mode' : ''}`}>{showCode && <LazyView><CodeViewer project={snapshot.project} openRequest={codeRequest}/></LazyView>}<div className="content" hidden={showCode}>{!showCanvas && !showCode && <PageHeader key={page} title={activePage.title}
    description={page === 'workspace' && snapshot.project
      ? projectName(snapshot.project) + ' · ' + (runningOrchestratorsCount + runningSubagentsCount) + ' em execução neste contexto'
      : activePage.description}
    actions={page === 'workspace' && snapshot.project ? <>
      {worktreeInspection?.available && <Button onClick={() => setWorktreesModal(true)}><GitBranch size={15} aria-hidden="true"/> Worktrees</Button>}
      <Button onClick={() => setPage('code')}><Code2 size={15} aria-hidden="true"/> Ver código</Button>
      <Button onClick={() => setPage('memory')}><BookOpen size={15} aria-hidden="true"/> Ver memórias</Button>
    </> : undefined}/>}

  {error && <ErrorAlert onDismiss={() => setError('')}>{error}</ErrorAlert>}
  {page === 'mcp' && <LazyView><McpManager project={snapshot.project}/></LazyView>}
  {page === 'telegram' && <TelegramSettings harnesses={snapshot.harnesses}/>}
  {page === 'telemetry' && <LazyView><TelemetryView/></LazyView>}
  {page === 'workflows' && <WorkflowEditor workflows={workflows} skills={snapshot.skills} setWorkflows={setWorkflows}
    loadError={workflowLoadError} workspace={snapshot.project} harnesses={snapshot.harnesses}
    pendingGenerateTrigger={workflowGenerateTrigger} onConsumeGenerateTrigger={() => setWorkflowGenerateTrigger(null)}/>}
  {page === 'specs' && <LazyView><Specifications key={snapshot.project ?? ''} workspace={snapshot.project}
    hasActiveSession={Boolean((current?.integrated && !current.archived && current.exitCode === undefined) ? current : orchestrators.find(s => s.integrated && !s.archived && s.exitCode === undefined))}
    canGenerateWorkflow={availableHarnesses.length > 0}
    onGenerateWorkflow={changeName => {
      setWorkflowGenerateTrigger({ key: Date.now(), source: 'openspec', changeName });
      setPage('workflows');
    }}
    onReviewChange={changeName => {
      const targetSession = (current?.integrated && !current.archived && current.exitCode === undefined)
        ? current
        : orchestrators.find(s => s.integrated && !s.archived && s.exitCode === undefined);
      if (!targetSession) return;
      void window.arsenal.openPlanReview(targetSession.project, targetSession.contextId, targetSession.id, {
        source: 'openspec',
        changeName,
      }).then(review => {
        setPlanReviewModal({ sessionId: targetSession.id, project: targetSession.project, contextId: targetSession.contextId, review });
      }).catch(failure => setError(failure instanceof Error ? failure.message : String(failure)));
    }}
    emptyContent={
    <EmptyState title="OpenSpec Brownfield" action={!snapshot.openspecPath && <button type="button"
      className="primary ui-compact" disabled={initializing} aria-busy={initializing} onClick={() => void initializeOpenSpec()}>
      {initializing ? <span className="loading-ring" aria-hidden="true"/> : <Plus size={17}/>} {initializing ? 'Inicializando…' : 'Inicializar OpenSpec'}
    </button>}>
      A inicialização cria a pasta openspec na raiz do projeto atual para organizar especificações, mudanças e tarefas.
    </EmptyState>}/></LazyView> }
  <div hidden={page !== 'workspace'} className="workspace-view">
    {snapshot.project && <section className="workspace-summary" aria-label="Resumo da central">
      <MetricCard className="workspace-kpi" classPrefix="workspace-kpi" icon={<TerminalSquare size={16}/>}
        label="Orquestradores" value={runningOrchestratorsCount} detail="em execução no contexto"/>
      <MetricCard className="workspace-kpi" classPrefix="workspace-kpi" icon={<GitBranch size={16}/>}
        label="Subagentes" value={runningSubagentsCount} detail="ativos vinculados"/>
      <MetricCard className="workspace-kpi" classPrefix="workspace-kpi" icon={<Cpu size={16}/>}
        label="Provedores" value={availableHarnesses.length + '/' + snapshot.harnesses.length}
        detail={<span title={availableHarnesses.map(item => item.name).join(', ')}>{availableHarnesses.map(item => item.name).join(' · ') || 'Nenhum CLI detectado'}</span>}/>
    </section>}
    {contextSwitcher}
    {!snapshot.project && <ProjectRequired/>}
    <div className="dashboard">{snapshot.project && !delegateModal && launchForm}
  {page === 'workspace' && snapshot.project && contexts.memory && <MemoryPanel key={snapshot.project + ":" + contexts.memory.id} project={snapshot.project} memory={contexts.memory}/>}
  </div>
  {snapshot.project && <AgentTree groups={allContextSessionGroups} currentId={current?.id} select={id => void openFromHistory(id)}
    delegate={delegate} onDelete={requestDelete} closing={closing}
    queuedSubagents={subagentQueue.pending.filter(item => item.project === snapshot.project && item.contextId === contexts.selected)}
    queueLimit={subagentQueue.limit}
    onCancelQueued={queuedId => void window.arsenal.cancelQueuedSubagent(queuedId).catch(failure => setError(failure instanceof Error ? failure.message : String(failure)))}/>}
  </div>{page === 'memory' && <MemoryLibrary key={snapshot.project ?? ''} project={snapshot.project} groups={contexts.groups} selected={contexts.selected} select={selectContext} memory={contexts.memory} loading={contexts.loading}/>}
  {page === 'skills' && <SkillsLibrary skills={snapshot.skills} busy={busy} useSkill={useSkill}
    onImport={async repository => {
      const result = await window.arsenal.importGithubSkills(repository);
      setSnapshot(result.snapshot);
      return result;
    }}/>}

  </div></div>
  {showCanvas && <div className="canvas-workspace">
    {error && <ErrorAlert onDismiss={() => setError('')}>{error}</ErrorAlert>}
    {canvasNotice && <div className="notice" role="status">{canvasNotice}</div>}
    {snapshot.project ? <AgentCanvas key={JSON.stringify([snapshot.project, contexts.selected, canvasView])}
      project={snapshot.project} context={contexts.selected} contexts={contexts.groups} loading={contexts.loading}
      projectPicker={<select className="session-skill agent-canvas-project" aria-label="Projeto do Canvas"
        value={snapshot.project} disabled={busy} onChange={event => {
          const directory = event.currentTarget.value;
          void updateProjects(() => window.arsenal.selectProject(directory));
        }}>
        {snapshot.projects.map(item => <option key={item.directory} value={item.directory} disabled={!item.available}>{projectName(item.directory)}</option>)}
      </select>}
      groups={canvasGroups} sessions={confirmedCanvasSessions} visible={canvasVisible} hiddenIds={hiddenCanvasIds}
      view={canvasView} selected={canvasSelected} conversations={conversationsByNode} revision={canvasRevision}
      pending={canvasPending?.project === snapshot.project && canvasPending.context === contexts.selected && canvasPending.view === canvasView ? canvasPending : undefined}
      activity={activity} closing={closing} selectContext={selectContext} selectView={setCanvasView}
      reveal={canvasReveal} onRevealed={() => setCanvasReveal(undefined)}
      areaRequest={canvasAreaRequest} onAreaRequest={request => {
        setCanvasReveal(undefined);
        setCanvasAreaRequest(request);
        setCanvasView('all');
      }} onAreaHandled={() => setCanvasAreaRequest(undefined)}
      attentionSessions={visibleSessions}
      navigate={(session, destination, chat) => {
        setCanvasView(destination);
        setCanvasReveal({ id: session.id, chat });
        if (chat) openCanvasConversation(session);
        else selectCanvasSession(session.id);
      }}
      select={selectCanvasSession} openChat={openCanvasConversation}
      closeChat={closeCanvasConversation} terminalTarget={mountCanvasTerminal}
      renderChat={session => renderSessionPanel(session, document, true)}
      launch={(point, areaId) => openCanvasLaunch(point, undefined, '', areaId)}
      openHidden={() => setHiddenModal(true)} hide={session => void hideCanvasNode(session)} stop={setPendingClose}
      rename={(session, host) => setRenameTarget({ session, host })} onDelete={requestDelete}
      pinnedShells={pinnedShells} shellCount={activeShellCount} canvasShellOpen={canvasShellOpen}
      onToggleShellDock={() => {
        if (canvasShellOpen) {
          setCanvasShellOpen(false);
          document.querySelector<HTMLElement>('.agent-canvas-viewport')?.focus({ preventScroll: true });
        } else {
          setCanvasShellOpen(true);
          if (!dockShells.length) void openShell();
        }
      }}
      onNewShell={point => void openShell({ cwd: snapshot.project ?? undefined, pinToCanvas: true, point })}
      onUnpinShell={unpinShellFromCanvas}
      onKillShell={id => void killShell(id)}
      shellTarget={mountShellCanvasTarget}
      onOpenTerminalForSession={session => void openShell({ cwd: session.worktree?.path || session.project })}/>
      : <ProjectRequired/>}
  </div>}
  {snapshot.project && <WorktreesManagerModal project={snapshot.project} open={worktreesModal} onClose={() => setWorktreesModal(false)}/>}
  {projectSwitch !== 'idle' && <LoadingOverlay className="ui-loading-overlay--viewport" label="Trocando de projeto…"
    detail="Carregando sessões, contextos e habilidades."/>}
  {pendingDelete?.session.project === snapshot.project && pendingDelete && (() => {
    const { host, error, includeSubagents = false } = pendingDelete;
    // O estado atual vence a cópia do clique: a sessão pode ter terminado enquanto o diálogo estava aberto.
    const session = contextSessions.find(item => item.id === pendingDelete.session.id) ?? pendingDelete.session;
    const deleting = closing.includes(session.id);
    const linked = session.mode === 'interactive' ? contextSessions.filter(item => item.parentId === session.id) : [];
    return <ConfirmDialog host={host.defaultView && !host.defaultView.closed ? host : document}
      title="Excluir sessão permanentemente?" confirm="Excluir permanentemente" confirming="Excluindo…"
      className="session-delete-dialog" confirmClassName="session-delete-confirm"
      busy={deleting} confirmDisabled={busy} error={error}
      onCancel={() => setPendingDelete(undefined)} onConfirm={() => void deleteSession(session, includeSubagents && linked.length > 0)}>
      <strong>{session.name} · {session.task || session.id.slice(0, 8)}</strong><br/>
      O histórico e o repasse da sessão no Agent Arsenal serão apagados de forma irreversível.
      {(!session.archived || session.live) && session.exitCode === undefined && !exitedSessions.has(session.id) && ' A execução em andamento será encerrada.'}
      {session.mode === 'interactive' && !(includeSubagents && linked.length) && ' Os subagentes vinculados serão preservados.'}
      {linked.length > 0 && <CheckboxField className="session-delete-subagents" checked={includeSubagents} disabled={deleting}
        label={`Excluir também ${linked.length === 1 ? 'o subagente vinculado' : `os ${linked.length} subagentes vinculados`}`}
        hint="Subagentes ativos ou na fila serão cancelados e seus registros e logs, apagados de forma irreversível."
        onChange={event => setPendingDelete(previous => previous && { ...previous, includeSubagents: event.target.checked })}/>}
    </ConfirmDialog>;
  })()}
  {pendingPurge && pendingPurge.sessions[0]?.project === snapshot.project && (() => {
    const { sessions: targets, host, error } = pendingPurge;
    const purging = targets.some(item => closing.includes(item.id));
    return <ConfirmDialog host={host.defaultView && !host.defaultView.closed ? host : document}
      title="Excluir sessões arquivadas?" confirm={`Excluir ${targets.length}`} confirming="Excluindo…"
      className="session-delete-dialog" confirmClassName="session-delete-confirm"
      busy={purging} confirmDisabled={busy} error={error}
      onCancel={() => setPendingPurge(undefined)} onConfirm={() => void purgeHiddenSessions(targets)}>
      <strong>{targets.length} {targets.length === 1 ? 'sessão arquivada será excluída' : 'sessões arquivadas serão excluídas'}</strong><br/>
      O histórico e os repasses dessas sessões no Agent Arsenal serão apagados de forma irreversível.
    </ConfirmDialog>;
  })()}
  <div hidden aria-hidden="true">
    {shells.map(shell => {
      const pinned = pinnedShellSet.has(shell.id);
      const target = pinned ? shellCanvasTargets[shell.id] : (shellDockBody ?? undefined);
      const activeShell = pinned
        ? Boolean(shellCanvasTargets[shell.id])
        : (shell.id === effectiveActiveShellId && (showCanvas ? canvasShellOpen : !terminalCollapsed && dockMode !== 'sessions'));
      return <DockedShellTerminal key={shell.id} shell={shell} active={activeShell} host={document} target={target} canvas={pinned} />;
    })}
  </div>
  <TerminalLayout collapsed={terminalCollapsed} onCollapsedChange={setTerminalCollapsed} onError={setError}
    dockMode={dockMode} onDockModeChange={setDockMode}
    compactWhenEmpty={!dockSession} canvas={showCanvas} canvasOpen={canvasShellOpen}
    onCanvasClose={() => {
      setCanvasShellOpen(false);
      document.querySelector<HTMLElement>('.agent-canvas-viewport')?.focus({ preventScroll: true });
    }}
    shellPane={() => (
      <ShellPanel
        shells={shells}
        profiles={shellProfiles}
        activeShellId={effectiveActiveShellId}
        pinnedShellIds={pinnedShellSet}
        project={snapshot.project}
        sessionWorktreePath={showCanvas ? canvasSelected?.worktree?.path : current?.worktree?.path}
        canvas={showCanvas}
        onSelect={setActiveShellId}
        onCreate={options => void openShell(options)}
        onRename={async (id, title) => { await window.arsenal.renameShell(id, title); }}
        onKill={id => void killShell(id)}
        onPinToCanvas={pinShellToCanvas}
        onBodyMount={setShellDockBody}
      />
    )}>{host => renderSessionPanel(showCanvas ? undefined : dockSession, host, false, <>
    {renameTarget?.session.project === snapshot.project && renameTarget &&
      <RenameSessionDialog key={renameTarget.session.id} session={renameTarget.session} host={renameTarget.host}
        close={() => setRenameTarget(undefined)}/>}
    {canvasResumeFallback && <ConfirmDialog title="Worktree indisponível" confirm="Usar pasta do projeto"
      destructive={false} onCancel={() => setCanvasResumeFallback(undefined)}
      onConfirm={() => {
        const { session, fresh, integrated: reopenIntegrated } = canvasResumeFallback;
        setCanvasResumeFallback(undefined);
        void resume(session, fresh, reopenIntegrated, true);
      }}>
      A pasta da worktree desta sessão está indisponível. Use a raiz do projeto para continuar.
    </ConfirmDialog>}
    {canvasForm && <Modal title="Nova sessão" size="compact" busy={busy}
      className="delegate-dialog" onClose={dismissCanvasLaunch} host={document} footer={launchActions}>
      {error && <ErrorAlert onDismiss={() => setError('')}>{error}</ErrorAlert>}
      {launchForm}
    </Modal>}
    {delegateModal && <Modal title="Configurar subagente" size="compact" className="delegate-dialog"
      host={host} busy={busy} initialFocus={taskInput} onClose={() => setDelegateModal(false)} footer={launchActions}>
      {error && <ErrorAlert onDismiss={() => setError('')}>{error}</ErrorAlert>}
      {launchForm}
    </Modal>}
    {!showCanvas && <TerminalSessions groups={sessionGroups} current={current} delegate={openDelegate} select={selectAgent} closing={closing}
      activity={activity} close={session => void hideSession(session)}
      hiddenCount={hiddenSessions.length} hiddenRunning={hiddenSessions.some(isSessionRunning)}
      openHidden={() => setHiddenModal(true)}/>}
    <HiddenSessionsDialog sessions={hiddenSessions} host={host.body.ownerDocument} closing={closing} busy={busy}
      open={hiddenModal} onClose={() => setHiddenModal(false)}
      onRestore={id => showCanvas ? restoreCanvasNode(id) : void openFromHistory(id)}
      onRestoreAll={ids => void restoreHiddenSessions(ids)}
      onDelete={requestDelete}
      onDeleteArchived={(targets, targetHost) => setPendingPurge({ sessions: targets, host: targetHost })}/>
    {pendingClose?.project === snapshot.project && pendingClose && <ConfirmDialog host={host}
      title="Encerrar sessão?" confirm="Encerrar sessão" onCancel={() => setPendingClose(undefined)}
      onConfirm={() => { setPendingClose(undefined); void closeSession(pendingClose, !showCanvas); }}>
      A execução de {pendingClose.name} será interrompida.
      {(activity[pendingClose.id]?.queued ?? 0) > 0 && ' Há itens aguardando execução na fila.'}
    </ConfirmDialog>}
    {pendingMigration?.project === snapshot.project && pendingMigration && <ConfirmDialog host={host}
      title="Retomar no modo integrado?" confirm="Abrir no modo integrado"
      destructive={!pendingMigration.archived && pendingMigration.exitCode === undefined}
      onCancel={() => setPendingMigration(undefined)}
      onConfirm={() => { setPendingMigration(undefined); void resume(pendingMigration, false, true); }}>
      {pendingMigration.archived || pendingMigration.exitCode !== undefined ? '' : 'O terminal nativo será encerrado. '}
      {pendingMigration.nativeResume ? 'O modo integrado tentará continuar a conversa original.'
        : pendingMigration.driver === 'codex' ? 'O modo integrado buscará a conversa original. Se ela estiver indisponível, abrirá uma nova com a memória do contexto.'
        : 'Uma nova conversa será aberta com a memória do contexto.'}
    </ConfirmDialog>}
  </>)}</TerminalLayout>
  {planReviewModal && (
    <PlanReviewModal
      key={planReviewModal.review.id}
      host={planReviewModal.host?.defaultView && !planReviewModal.host.defaultView.closed ? planReviewModal.host : undefined}
      review={planReviewModal.review}
      project={planReviewModal.project}
      contextId={planReviewModal.contextId}
      sessionId={planReviewModal.sessionId}
      skills={snapshot.skills}
      canGenerateWorkflow={availableHarnesses.length > 0}
      onGenerateWorkflow={review => {
        const approvedTasks: string[] = [];
        const pendingTasks: string[] = [];
        const rejectedTasks: string[] = [];
        for (const doc of review.documents) {
          for (const task of doc.tasks) {
            const status = review.taskApprovals?.[task.id] ?? 'pending';
            const label = `[${doc.relativePath ?? doc.name} · ${task.section}] ${task.title}`;
            if (status === 'approved') approvedTasks.push(label);
            else if (status === 'rejected') rejectedTasks.push(label);
            else pendingTasks.push(label);
          }
        }
        const plan: WorkflowGenerationPlanInput = {
          title: review.title,
          source: review.source,
          openspecChange: review.openspecChange ? {
            changeName: review.openspecChange.changeName,
            relativePath: review.openspecChange.relativePath,
          } : undefined,
          documents: review.documents.map(doc => ({
            id: doc.id,
            name: doc.name,
            relativePath: doc.relativePath,
            content: doc.content,
          })),
          approvedTasks,
          pendingTasks,
          rejectedTasks,
          generalNote: review.generalNote || undefined,
        };
        setPlanReviewModal(null);
        setWorkflowGenerateTrigger({ key: Date.now(), source: 'plan', plan });
        setPage('workflows');
      }}
      onClose={() => setPlanReviewModal(null)}
      onUpdated={next => setPlanReviewModal(previous =>
        previous?.sessionId === planReviewModal.sessionId && previous.review.id === next.id
          ? { ...previous, review: next }
          : previous)}
    />
  )}
  </div></WorkspaceShell>;
}
