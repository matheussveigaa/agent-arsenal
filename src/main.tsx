import { GithubSkillsImport } from './github-skills';
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { createPortal } from 'react-dom';
import { Terminal as XTerminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SerializeAddon } from '@xterm/addon-serialize';
import { Activity, ArrowDownToLine, Blocks, BookOpen, CheckCircle2, ChevronDown, Circle, Code2, FileText, FolderOpen, GitFork, Layers3, Plus, ShieldCheck, Square, TerminalSquare, X } from 'lucide-react';
import '@xterm/xterm/css/xterm.css';
import './style.css';
import './motion.css';
import { AgentTree, ArchivedOutput, groupSessions, isSessionRunning, type AgentSession as Session } from './agents';
import { HiddenSessionsDialog } from './hidden-sessions';
import { Projects, type ProjectItem } from './projects';
import { Specifications, type SpecProject } from './specifications';
import { TerminalLayout } from './terminal-layout';
import { TerminalSessions } from './terminal-sessions';
import { TerminalUsage } from './conversation-usage';
import { emptyComposerDraft, OrchestratorComposer, OrchestratorView, useConversation, type ChatPanel, type ChatSkillRef,
  type ComposerDraft, type Conversation, type ConversationPreview, type SessionActivity } from './orchestrator';
import { CliDiagnostics, type CliDiagnostic } from './cli-diagnostics';
import { findTerminalMatches, TerminalSearch } from './terminal-search';
import { providerIcons, useSessionDefaults, useSessionModels, type HarnessModel, type SessionModel } from './session-models';
import { ContextFollowup, ContextSwitcher, HandoffEditor, MemoryLibrary, MemoryPanel, useContexts, type AgentArchive, type ContextMemory, type ContextSummary, type MemoryAction, type TrashItem } from './contexts';
import { WorkflowEditor, type Workflow } from './workflows';
import { CodeViewer, type GitOriginalResult, type WorkspaceDirResult, type WorkspaceEntry, type WorkspaceFileResult } from './code-viewer';
import { ConfirmDialog, EmptyState, ErrorAlert, ProjectRequired } from './ui';

type Harness = { id: string; name: string; path: string | null };
type Skill = { id: string; name: string; description: string; category: string; scope: string; usable: boolean; repository?: string };
type Snapshot = { project: string | null; harnesses: Harness[]; skills: Skill[]; openspecPath: string | null; projects: ProjectItem[]; hiddenTerminals: string[]; selection: { contextId?: string; agentId?: string } };
type Event = { type: string; id?: string; data?: string; text?: string; exitCode?: number; activity?: SessionActivity; preview?: ConversationPreview; session?: Session;
  provider?: Pick<Session, 'driver' | 'name' | 'model' | 'effort' | 'nativeResume'> };
interface ArsenalApiExtras {
  sendPrompt(id: string, text: string, images?: string[], workflow?: string, skills?: ChatSkillRef[]): Promise<void>;
  changeSessionProvider(project: string, context: string, id: string, provider: string): Promise<void>;
  listWorkflows(): Promise<Workflow[]>;
  saveWorkflow(workflow: Workflow): Promise<Workflow[]>;
  removeWorkflow(id: string): Promise<Workflow[]>;
  controlWorkflow(id: string, run: string, action: 'resume' | 'cancel', confirmed: boolean): Promise<void>;
  openConversationLink(project: string, href: string): Promise<void>;
  refreshSessionLimits(project: string, context: string, id: string): Promise<void>;
  removeMessage(id: string, messageId: string): Promise<void>;
  recoverMessage(id: string, messageId: string): Promise<ComposerDraft>;
  answerQuestion(project: string, context: string, id: string, request: string, answers: string[][] | null): Promise<void>;
  copyTerminal(text: string): Promise<void>;
  pasteTerminal(): Promise<string>;
  harnessDiagnostic(id: string): Promise<CliDiagnostic>;
  listWorkspaceDir(project: string, relativePath?: string): Promise<WorkspaceDirResult>;
  searchWorkspaceFiles(project: string, query?: string): Promise<WorkspaceEntry[]>;
  readWorkspaceFile(project: string, relativePath: string): Promise<WorkspaceFileResult>;
  writeWorkspaceFile(project: string, relativePath: string, content: string): Promise<{ path: string; size: number; mtimeMs: number }>;
  readGitOriginal(project: string, relativePath: string): Promise<GitOriginalResult>;
}
declare global { interface Window { arsenal: ArsenalApiExtras & { chooseProject(): Promise<Snapshot>; selectProject(project: string): Promise<Snapshot>; removeProject(project: string): Promise<Snapshot>; rememberSelection(project: string, context: string, agent?: string): Promise<void>; setTerminalHidden(project: string, id: string, hidden: boolean): Promise<void>; deleteAgent(project: string, context: string, id: string): Promise<void>; readAgentArchive(project: string, context: string, id: string): Promise<AgentArchive>; readConversation(project: string, context: string, id: string, before?: number): Promise<Conversation>; resumeAgent(options: {project: string; contextId: string; id: string; fresh: boolean; integrated?: boolean}): Promise<Session>; snapshot(): Promise<Snapshot>; importGithubSkills(repository: string): Promise<{repository: string; count: number; snapshot: Snapshot}>; workspaceSpecs(project: string): Promise<SpecProject[]>; initializeOpenSpec(project: string): Promise<{status: 'created' | 'existing'; snapshot: Snapshot}>; harnessModels(project: string, driver: string): Promise<HarnessModel[]>; changeSessionModel(project: string, context: string, id: string, options: SessionModel): Promise<void>; launch(options: SessionModel & {driver: string; integrated?: boolean; mode: string; project: string; prompt: string; skills?: {id: string; scope: string}[]; contextId: string; parentId?: string}): Promise<Session>; listContexts(project: string): Promise<ContextSummary[]>; readContext(project: string, id: string): Promise<ContextMemory>; createContext(project: string, name: string): Promise<ContextSummary>; saveMemory(project: string, id: string, kind: 'context' | 'project', text: string): Promise<void>; saveHandoff(project: string, id: string, session: string, text: string): Promise<void>; listTrash(project: string): Promise<TrashItem[]>; archiveMemory(project: string, id: string, action: MemoryAction): Promise<void>; restoreMemory(project: string, trashId: string): Promise<void>; purgeMemory(project: string, trashId: string): Promise<void>; copyFollowup(id: string, task: string): Promise<void>; copyHandoff(project: string, context: string, id: string): Promise<void>; interrupt(id: string): Promise<void>; decideApproval(project: string, context: string, id: string, request: string, allowed: boolean, remember?: boolean): Promise<void>; setAutonomous(project: string, context: string, id: string, enabled: boolean): Promise<void>; attach(id: string): void; written(id: string): void; detach(id: string): void; write(id: string, data: string): void; resize(id: string, cols: number, rows: number): void; stop(id: string): Promise<void>; onEvent(fn: (event: Event) => void): () => void } } }
const empty: Snapshot = { project: null, harnesses: [], skills: [], openspecPath: null, projects: [], hiddenTerminals: [], selection: {} };

function Terminal({ session, active, host }: { session: Session; active: boolean; host: Document }) {
  const root = useRef<HTMLDivElement>(null);
  const terminal = useRef<XTerminal>();
  const screen = useRef('');
  const pending = useRef<string>();
  const match = useRef(0);
  const [searching, setSearching] = useState(false);
  const [menu, setMenu] = useState(false);
  const [clipboardError, setClipboardError] = useState('');
  const [scrolledBack, setScrolledBack] = useState(false);
  const writable = session.exitCode === undefined && !session.integrated && session.mode === 'interactive';

  function search(query: string, step: number) {
    const term = terminal.current;
    const matches = term ? findTerminalMatches(term, query) : [];
    match.current = !step || !matches.length ? 0 : (match.current + step + matches.length) % matches.length;
    const result = matches[match.current];
    if (result) {
      term?.select(result.column, result.row, result.length);
      term?.scrollToLine(result.row);
    } else term?.clearSelection();
    return { index: match.current, count: matches.length };
  }

  async function copy() {
    setMenu(false);
    const selection = terminal.current?.getSelection();
    if (!selection) return;
    try { await window.arsenal.copyTerminal(selection); }
    catch (error) { setClipboardError(String(error)); }
  }

  async function paste() {
    setMenu(false);
    const term = terminal.current;
    try {
      const text = await window.arsenal.pasteTerminal();
      if (term && terminal.current === term && !term.options.disableStdin && text) {
        term.paste(text);
        term.focus();
      }
    } catch (error) { setClipboardError(String(error)); }
  }
  useLayoutEffect(() => {
    const element = root.current!;
    const owner = element.ownerDocument.defaultView ?? window;
    const reducedMotion = owner.matchMedia('(prefers-reduced-motion: reduce)');
    const term = new XTerminal({ cursorBlink: !reducedMotion.matches, fontFamily: 'Cascadia Code, Consolas, monospace', fontSize: 13, lineHeight: 1.35, scrollback: 5000, theme: { background: '#111419', foreground: '#d6dbe1', cursor: '#c4f06b', selectionBackground: '#56673a' } });
    const addon = new FitAddon();
    const serialize = new SerializeAddon();
    term.loadAddon(addon);
    term.loadAddon(serialize);
    term.open(element);
    terminal.current = term;
    const updateCursor = () => { term.options.cursorBlink = !reducedMotion.matches; };
    reducedMotion.addEventListener('change', updateCursor);
    let wasScrolledBack = false;
    let scrollFrame: number | undefined;
    const updateScroll = () => {
      const { baseY, viewportY } = term.buffer.active;
      const next = viewportY < baseY;
      if (wasScrolledBack === next) return;
      wasScrolledBack = next;
      setScrolledBack(next);
    };
    const scheduleScrollUpdate = () => {
      if (scrollFrame !== undefined) return;
      scrollFrame = owner.requestAnimationFrame(() => {
        scrollFrame = undefined;
        updateScroll();
      });
    };
    setScrolledBack(false);
    // The viewport can scroll without a buffer scroll notification from xterm.
    element.addEventListener('scroll', scheduleScrollUpdate, true);
    const scroll = term.onScroll(scheduleScrollUpdate);
    const output = term.onWriteParsed(scheduleScrollUpdate);
    term.attachCustomKeyEventHandler(event => {
      if (event.type !== 'keydown' || !event.ctrlKey || event.altKey || event.metaKey) return true;
      const key = event.key.toLowerCase();
      if (key === 'f' && !event.shiftKey) setSearching(true);
      else if (key === 'c' && event.shiftKey) void copy();
      else if (key === 'v' && event.shiftKey) void paste();
      else return true;
      event.preventDefault();
      return false;
    });
    let restoring = Boolean(screen.current);
    function completeChunk(chunk: string) {
      if (terminal.current === term && pending.current === chunk) {
        pending.current = undefined;
        window.arsenal.written(session.id);
      }
    }
    const outstanding = pending.current;
    if (screen.current || outstanding) {
      term.write(screen.current + (outstanding ?? ''), () => {
        restoring = false;
        if (outstanding) completeChunk(outstanding);
      });
      screen.current = '';
    }
    const input = term.onData(data => {
      if (restoring) return;
      for (let offset = 0; offset < data.length; offset += 32768) {
        window.arsenal.write(session.id, data.slice(offset, offset + 32768));
      }
    });
    const off = window.arsenal.onEvent(e => {
      if (e.id !== session.id || e.type !== 'data' || !e.data) return;
      const chunk = e.data;
      pending.current = chunk;
      term.write(chunk, () => completeChunk(chunk));
    });
    window.arsenal.attach(session.id);
    let frame = 0;
    let lastSize = '';
    const observer = new owner.ResizeObserver(() => {
      owner.cancelAnimationFrame(frame);
      frame = owner.requestAnimationFrame(() => {
        if (!element.clientWidth || !element.clientHeight) return;
        addon.fit();
        updateScroll();
        const size = term.cols + ':' + term.rows;
        if (size !== lastSize) {
          lastSize = size;
          window.arsenal.resize(session.id, term.cols, term.rows);
        }
      });
    });
    observer.observe(element);
    return () => {
      owner.cancelAnimationFrame(frame);
      observer.disconnect();
      off();
      input.dispose();
      scroll.dispose();
      output.dispose();
      element.removeEventListener('scroll', scheduleScrollUpdate, true);
      if (scrollFrame !== undefined) owner.cancelAnimationFrame(scrollFrame);
      reducedMotion.removeEventListener('change', updateCursor);
      terminal.current = undefined;
      screen.current = serialize.serialize();
      term.dispose();
    };
  }, [session.id, host]);
  useEffect(() => {
    if (terminal.current) terminal.current.options.disableStdin = session.exitCode !== undefined || session.integrated || session.mode === 'background-subagent';
  }, [session.exitCode, session.integrated, session.mode, host]);
  useEffect(() => {
    if (!active) return;
    const owner = host.defaultView ?? window;
    const frame = owner.requestAnimationFrame(() => terminal.current?.focus());
    return () => owner.cancelAnimationFrame(frame);
  }, [active, host]);
  return <div className="terminal terminal-output-pane" style={{ display: active ? 'flex' : 'none' }}>
    {active && (searching
      ? <TerminalSearch search={search} close={() => { setSearching(false); terminal.current?.clearSelection(); terminal.current?.focus(); }}/>
      : <button className="terminal-find" type="button" title="Ctrl+F" onClick={() => setSearching(true)}>Buscar na saída</button>)}
    <div className="terminal-screen" ref={root} onContextMenu={event => { event.preventDefault(); setMenu(true); }}/>
    {active && scrolledBack && !searching && !menu && <button type="button" className="terminal-jump"
      onClick={() => { terminal.current?.scrollToBottom(); terminal.current?.focus(); }}>
      <ArrowDownToLine size={15} aria-hidden="true"/> Ir para o fim
    </button>}
    {active && menu && <div className="terminal-clipboard" onBlur={event => {
      if (!event.currentTarget.contains(event.relatedTarget)) setMenu(false);
    }} onKeyDown={event => { if (event.key === 'Escape') { setMenu(false); terminal.current?.focus(); } }}>
      <button type="button" autoFocus={terminal.current?.hasSelection()} onClick={() => void copy()} disabled={!terminal.current?.hasSelection()}>Copiar seleção</button>
      <button type="button" autoFocus={writable && !terminal.current?.hasSelection()} onClick={() => void paste()} disabled={!writable}>Colar no terminal</button>
      <button type="button" autoFocus={!writable && !terminal.current?.hasSelection()} onClick={() => { setMenu(false); terminal.current?.focus(); }}>Fechar</button>
    </div>}
    {active && clipboardError && <p role="alert">{clipboardError}</p>}
  </div>;
}
const navigation = [
  { id: 'workspace', label: 'Central de agentes', Icon: TerminalSquare },
  { id: 'code', label: 'Código', Icon: Code2 },
  { id: 'memory', label: 'Memórias', Icon: BookOpen },
  { id: 'specs', label: 'Especificações', Icon: Layers3 },
  { id: 'skills', label: 'Skills', Icon: Blocks },
  { id: 'workflows', label: 'Workflows', Icon: GitFork },
];

function App() {
  const [snapshot, setSnapshot] = useState<Snapshot>(empty); const [page, setPage] = useState('workspace');
  const [workflows, setWorkflows] = useState<Workflow[]>([]);
  const [workflowLoadError, setWorkflowLoadError] = useState('');
  const [workflowSelections, setWorkflowSelections] = useState<Record<string, string | undefined>>({});
  useEffect(() => { void window.arsenal.listWorkflows().then(setWorkflows).catch(error => setWorkflowLoadError(String(error))); }, []);
  const { driver, selectDriver: setDriver, preference, savePreference } = useSessionDefaults();
  const [sessions, setSessions] = useState<Session[]>([]); const [active, setActive] = useState(''); const [prompt, setPrompt] = useState(''); const [subagent, setSubagent] = useState(false); const [busy, setBusy] = useState(false); const [error, setError] = useState(''); const [notices, setNotices] = useState<Record<string, boolean>>({});
  const [parentId, setParentId] = useState('');
  const [delegateModal, setDelegateModal] = useState(false);
  const [hiddenModal, setHiddenModal] = useState(false);
  const [pendingPurge, setPendingPurge] = useState<{ sessions: Session[]; host: Document; error?: string }>();
  const [integrated, setIntegrated] = useState(true);
  const [rawConversation, setRawConversation] = useState('');
  const [copiedHandoff, setCopiedHandoff] = useState('');
  const contexts = useContexts(snapshot.project, setError);
  const [selectedSkills, setSelectedSkills] = useState<Skill[]>([]);
  const sessionModels = useSessionModels({ workspace: snapshot.project, driver,
    binary: snapshot.harnesses.find(harness => harness.id === driver)?.path,
    visible: page === 'workspace', subagent, prompt, hasSkill: selectedSkills.length > 0,
    preference, savePreference });
  const taskInput = useRef<HTMLTextAreaElement>(null);
  const [initializing, setInitializing] = useState(false);
  const [activity, setActivity] = useState<Record<string, SessionActivity>>({});
  const [drafts, setDrafts] = useState<Record<string, ComposerDraft>>({});
  const [chatPanel, setChatPanel] = useState<{ id: string; panel: ChatPanel }>();
  const [handoffDraft, setHandoffDraft] = useState<{ id: string; text?: string }>();
  const [recoveringDraft, setRecoveringDraft] = useState<string>();
  const recoveringDraftRef = useRef<string>();
  const [pendingClose, setPendingClose] = useState<Session>();
  const [pendingMigration, setPendingMigration] = useState<Session>();
  const [pendingDelete, setPendingDelete] = useState<{ session: Session; host: Document; error?: string }>();
  const [deletedSessions, setDeletedSessions] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    const refresh = () => window.arsenal.snapshot().then(setSnapshot).catch(error => setError(String(error)));
    void refresh();
    return window.arsenal.onEvent(event => {
      if (event.type === 'session-activity' && event.id && event.activity) {
        const { id, activity } = event;
        setActivity(previous => ({ ...previous, [id]: activity }));
      }
      if (event.type === 'workspace-changed') void refresh();
      if (event.type === 'session-launched' && event.session) {
        const session = event.session;
        setSessions(previous => [...previous.filter(item => item.id !== session.id), session]);
      }
      if (event.type === 'session-provider' && event.provider) {
        const { id, provider } = event;
        setSessions(previous => previous.map(session => session.id === id ? { ...session, ...provider } : session));
      }
      if (event.type === 'exit') setSessions(previous => previous.map(session => session.id === event.id ? { ...session, exitCode: event.exitCode } : session));
      if (event.type === 'notice' && event.id) setNotices(previous => ({ ...previous, [event.id!]: true }));
      if (event.type === 'session-error') setError(event.text || 'Falha de comunicação com o terminal.');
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
    setSelectedSkills(previous => previous.filter(skill => skill.scope !== 'project'));
  }, [snapshot.project]);

  function useSkill(skill: Skill) {
    setSelectedSkills(previous => previous.some(item => item.id === skill.id && item.scope === skill.scope) ? previous : [...previous, skill]);
    setPage('workspace');
    requestAnimationFrame(() => taskInput.current?.focus());
  }

  async function updateProjects(action: () => Promise<Snapshot>) {
    setBusy(true);
    setError('');
    try { setSnapshot(await action()); }
    catch (error) { setError(error instanceof Error ? error.message : String(error)); }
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

  async function openFromHistory(id: string) {
    if (!snapshot.project) return;
    try {
      if (snapshot.hiddenTerminals.includes(id)) await setTerminalHidden(snapshot.project, id, false);
      selectAgent(id);
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    }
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
    if (!snapshot.project) return;
    setBusy(true);
    setError('');
    try {
      const session = await window.arsenal.launch({
        driver,
        mode: subagent ? 'background-subagent' : 'interactive',
        integrated: !subagent && integrated,
        project: snapshot.project,
        contextId: contexts.selected,
        parentId: subagent ? selectedParent?.id : undefined,
        prompt,
        skills: selectedSkills.map(({ id, scope }) => ({ id, scope })),
        ...sessionModels.value,
      });
      setSessions(previous => [...previous, session]);
      setActive(session.id);
      remember(session.contextId, session.id);
      setPrompt('');
      setDelegateModal(false);
      setSelectedSkills([]);
      setPage('workspace');
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }
  const [closing, setClosing] = useState<string[]>([]);
  const projectSessions = sessions.filter(session => session.project === snapshot.project);
  const saved = (contexts.memory?.agents ?? []).filter(agent => !deletedSessions.has(agent.id));
  const savedById = new Map(saved.map(agent => [agent.id, agent]));
  const openSessions = projectSessions.filter(session => session.contextId === contexts.selected)
    .map(session => {
      const entry = savedById.get(session.id);
      return { ...session, title: entry?.title ?? session.title, delivery: entry?.delivery, effective: entry?.effective };
    });
  const openedIds = new Set(openSessions.map(session => session.id));
  const names = new Map(saved.map(agent => [agent.id, agent.agent]));
  const history: Session[] = saved.filter(agent => !openedIds.has(agent.id)).map(agent => ({
    id: agent.id, driver: agent.driver ?? '', name: agent.agent, title: agent.title,
    integrated: agent.integrated, delivery: agent.delivery,
    mode: agent.mode === 'background-subagent' ? 'background-subagent' : 'interactive',
    project: snapshot.project!, contextId: contexts.selected, task: agent.task, skillName: agent.skillName, model: agent.model, effort: agent.effort,
    effective: agent.effective,
    parentId: agent.parentId, parentName: agent.parentName ?? (agent.parentId ? names.get(agent.parentId) : undefined),
    exitCode: agent.exitCode, interrupted: agent.interrupted, archived: true, nativeResume: agent.nativeResume, workflowChild: agent.workflowChild,
    live: agent.workflowChild && agent.live,
  }));
  const contextSessions = [...openSessions, ...history];
  const hiddenTerminals = new Set(snapshot.hiddenTerminals);
  const hiddenSessions = contextSessions.filter(session => hiddenTerminals.has(session.id));
  useEffect(() => { if (hiddenModal && !hiddenSessions.length) setHiddenModal(false); }, [hiddenModal, hiddenSessions.length]);
  const visibleSessions = contextSessions.filter(session => !hiddenTerminals.has(session.id));
  const sessionGroups = groupSessions(visibleSessions);
  const current = visibleSessions.find(session => session.id === active)
    ?? visibleSessions.filter(session => !session.archived).at(-1) ?? visibleSessions[0];
  const hasConversation = current?.integrated || current?.mode === 'background-subagent';
  const hasComposer = Boolean(current?.integrated && current.mode === 'interactive' && !current.archived && current.exitCode === undefined);
  const hasTerminalUsage = !hasConversation && current?.driver === 'antigravity';
  const chat = useConversation(hasConversation || hasTerminalUsage ? current : undefined);
  const draft = current ? drafts[current.id] ?? emptyComposerDraft : emptyComposerDraft;
  const canRecoverDraft = !recoveringDraft && !draft.message && !draft.images.length;
  const resumable = contextSessions.filter(session => session.id !== current?.id && session.mode === 'interactive'
    && (session.archived ? session.nativeResume || (session.driver === 'codex' && !session.integrated) : session.exitCode === undefined));
  const unresolvedHandoffs = current?.mode === 'interactive'
    ? contextSessions.filter(session => session.parentId === current.id && (session.delivery === 'pending' || session.delivery === 'failed'))
    : [];
  const nextHandoff = unresolvedHandoffs[0];
  const rawVisible = !hasConversation || rawConversation === current?.id;
  const orchestrators = openSessions.filter(session => session.mode === 'interactive' && session.exitCode === undefined && !closing.includes(session.id));
  const selectedParent = orchestrators.find(session => session.id === parentId)
    ?? orchestrators.find(session => session.id === (current?.parentId ?? current?.id)) ?? orchestrators[0];

  function delegate(id: string) {
    setParentId(id);
    setSubagent(true);
    requestAnimationFrame(() => taskInput.current?.focus());
  }
  function openDelegate(id: string, task = '') {
    setParentId(id);
    setSubagent(true);
    setPrompt(task);
    setError('');
    setDelegateModal(true);
  }
  const currentContext = contexts.groups.find(group => group.id === contexts.selected);

  async function resume(session: Session, fresh: boolean, switchToIntegrated = false) {
    setBusy(true);
    setError('');
    try {
      const reopened = await window.arsenal.resumeAgent({ project: session.project, contextId: session.contextId, id: session.id, fresh, integrated: switchToIntegrated });
      setSessions(previous => [...previous.filter(item => item.id !== reopened.id), reopened]);
      setActive(reopened.id);
      remember(reopened.contextId, reopened.id);
    } catch (error) { setError(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  }

  async function recoverQueuedDraft(id: string, messageId: string) {
    if (!canRecoverDraft || recoveringDraftRef.current) return;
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

  async function closeSession(session: Session) {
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
      await setTerminalHidden(session.project, id, true);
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

  async function deleteSession(session: Session) {
    const { id } = session;
    setClosing(previous => [...previous, id]);
    try {
      await window.arsenal.deleteAgent(session.project, session.contextId, id);
      removeDeletedSessions([session]);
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
  const launchForm = <section className="panel launch"><div className="panel-heading"><div><div className="section-kicker">01 / NOVA SESSÃO</div><h2>Inicie um agente</h2>{currentContext && <p className="terminal-context-name">Contexto: {currentContext.name}</p>}</div><div className="icon-box"><Plus size={18}/></div></div><label>HARNESS</label><div className="harnesses">{snapshot.harnesses.map(h => <button key={h.id} className={`harness ${driver === h.id ? 'chosen' : ''}`} onClick={() => setDriver(h.id)}><span className={`harness-logo ${h.id}`}>{providerIcons[h.id]}</span><span><strong>{h.name}</strong><small><i className={h.path ? 'available' : ''}/>{h.path ? 'Disponível' : 'Não encontrado'}</small></span>{driver === h.id && <CheckCircle2 size={16}/>}</button>)}</div><CliDiagnostics key={driver} driver={driver}/><label>TIPO DE SESSÃO</label><div className="switch"><button disabled={delegateModal} className={!subagent ? 'on' : ''} onClick={() => setSubagent(false)}>Orquestrador</button><button className={subagent ? 'on' : ''} onClick={() => setSubagent(true)}>Subagente</button></div>
{subagent && <>
  <label htmlFor="parent-agent">ORQUESTRADOR</label>
  {orchestrators.length ? <select id="parent-agent" className="session-skill" value={selectedParent?.id} disabled={busy} onChange={event => setParentId(event.target.value)}>
    {orchestrators.map(agent => <option key={agent.id} value={agent.id}>{agent.name} · {agent.task || agent.id.slice(0, 8)}</option>)}
  </select> : <p>Abra um orquestrador neste contexto para criar um subagente.</p>}
</>}
{!subagent && <label className="orchestrator-mode">
  <input type="checkbox" checked={integrated} disabled={busy} onChange={event => setIntegrated(event.target.checked)}/>
  Orquestrador integrado
</label>}
{!subagent && <p className="hint">{integrated ? 'Recebe repasses automaticamente e processa as mensagens em fila.' : 'Terminal nativo com comandos do CLI e repasses disponíveis no histórico.'}</p>}
<fieldset className="session-skills" disabled={busy}>
  <legend>SKILLS (OPCIONAL)</legend>
  <p>Selecione quantas precisar. As instruções seguem a ordem de seleção.</p>
  <div className="session-skills-list">
    {snapshot.skills.filter(skill => skill.usable).map(skill => {
      const position = selectedSkills.findIndex(item => item.id === skill.id && item.scope === skill.scope);
      return <label key={`${skill.scope}:${skill.id}`}><input type="checkbox" checked={position >= 0} onChange={() => setSelectedSkills(previous => position >= 0 ? previous.filter(item => item.id !== skill.id || item.scope !== skill.scope) : [...previous, skill])}/><span>{skill.name} ({skill.scope})</span>{position >= 0 && <small>{position + 1}</small>}</label>;
    })}
    {selectedSkills.filter(skill => !snapshot.skills.some(item => item.usable && item.id === skill.id && item.scope === skill.scope)).map(skill => <label key={`${skill.scope}:${skill.id}`}><input type="checkbox" checked onChange={() => setSelectedSkills(previous => previous.filter(item => item.id !== skill.id || item.scope !== skill.scope))}/><span>{skill.name} (indisponível — remova para continuar)</span></label>)}
  </div>
</fieldset>{snapshot.project && <><label htmlFor="session-task">{subagent || selectedSkills.length ? 'TAREFA' : 'TAREFA (OPCIONAL)'}</label><textarea id="session-task" ref={taskInput} disabled={busy} placeholder="Descreva a tarefa da sessão..." value={prompt} onChange={e => setPrompt(e.target.value)}/></>}{sessionModels.fields(busy)}<button className="primary" aria-busy={busy} disabled={busy || !snapshot.project || !currentContext || (subagent && (!selectedParent || sessionModels.loading)) || !snapshot.harnesses.some(h => h.id === driver && h.path) || selectedSkills.some(skill => !snapshot.skills.some(item => item.usable && item.id === skill.id && item.scope === skill.scope)) || ((subagent || selectedSkills.length > 0) && !prompt.trim())} onClick={launch}>{busy ? <span className="loading-ring" aria-hidden="true"/> : <Plus size={17}/>} {busy ? 'Iniciando...' : subagent ? 'Lançar subagente' : 'Abrir orquestrador'}</button></section>;
  return <div className="app"><aside className="sidebar"><div className="brand"><img className="brand-icon" src={new URL('../resources/icon-512.png', import.meta.url).href} alt=""/><div><strong>agent arsenal</strong><span>WORKSPACE</span></div></div><div className="side-label">ESPAÇO DE TRABALHO</div><nav aria-label="Espaço de trabalho">
    {navigation.map(({ id, label, Icon }) => <button key={id} type="button" className={page === id ? 'selected' : ''}
      aria-current={page === id ? 'page' : undefined} onClick={() => setPage(id)}><Icon size={18}/> {label}
      {id === 'skills' && <small>{snapshot.skills.length}</small>}
    </button>)}
  </nav><div className="side-bottom"><span className="status-dot"/> AMBIENTE LOCAL <span className="version">v0.5.14</span></div></aside>
  <main className="workspace-main"><header><div className="breadcrumb">WORKSPACE <span>/</span> {page === 'workspace' ? 'CENTRAL DE AGENTES' : page === 'code' ? 'CÓDIGO' : page === 'memory' ? 'MEMÓRIAS' : page === 'specs' ? 'ESPECIFICAÇÕES' : page === 'workflows' ? 'WORKFLOWS' : 'SKILLS'}</div><Projects items={snapshot.projects} selected={snapshot.project} busy={busy} select={directory => void updateProjects(() => window.arsenal.selectProject(directory))} add={() => void updateProjects(() => window.arsenal.chooseProject())} remove={directory => void updateProjects(() => window.arsenal.removeProject(directory))}/></header>
  <div className="workspace-panes"><div className={`workspace-scroll ${page === 'code' ? 'code-mode' : ''}`}>{page === 'code' && <CodeViewer project={snapshot.project}/>}<div className="content" hidden={page === 'code'}><div className="heading" key={page}><div><div className="eyebrow"><span/> SEU AMBIENTE DE DESENVOLVIMENTO</div><h1>{page === 'workspace' ? 'Central de agentes' : page === 'memory' ? 'Memórias do projeto' : page === 'specs' ? 'Especificações' : page === 'workflows' ? 'Workflows' : 'Biblioteca de skills'}</h1><p>{page === 'workspace' ? 'Orquestre seus agentes locais em um só lugar.' : page === 'memory' ? 'Consulte as notas, decisões e repasses de cada contexto.' : page === 'specs' ? 'Consulte os documentos OpenSpec agrupados por projeto.' : page === 'workflows' ? 'Conecte etapas de skills e instruções aos eventos do chat.' : 'Explore o catálogo e as skills disponíveis no seu ambiente.'}</p></div>{page === 'workspace' && snapshot.project && <div style={{ display: 'flex', gap: 8 }}><button className="context-action" onClick={() => setPage('code')}><Code2 size={15}/> Ver código</button><button className="context-action" onClick={() => setPage('memory')}><BookOpen size={15}/> Ver memórias</button></div>}</div>
  {error && <ErrorAlert onDismiss={() => setError('')}>{error}</ErrorAlert>}
  {page === 'workflows' && <WorkflowEditor workflows={workflows} skills={snapshot.skills} setWorkflows={setWorkflows}
    loadError={workflowLoadError} workspace={snapshot.project} harnesses={snapshot.harnesses}/>}
  {page === 'specs' && <Specifications key={snapshot.project ?? ''} workspace={snapshot.project} emptyContent={
    <EmptyState title="OpenSpec Brownfield" action={!snapshot.openspecPath && <button type="button"
      className="primary ui-compact" disabled={initializing} aria-busy={initializing} onClick={() => void initializeOpenSpec()}>
      {initializing ? <span className="loading-ring" aria-hidden="true"/> : <Plus size={17}/>} {initializing ? 'Inicializando…' : 'Inicializar OpenSpec'}
    </button>}>
      Esta pasta ainda não tem OpenSpec. Inicialize aqui se ela for a raiz do projeto.
    </EmptyState>}/> }
  <div hidden={page !== 'workspace'} className="workspace-view">
    {snapshot.project && <ContextSwitcher key={snapshot.project} groups={contexts.groups} selected={contexts.selected} select={selectContext} create={async name => { const item = await contexts.create(name); if (item) { setActive(''); remember(item.id); } }} members={projectSessions}/>}
    {!snapshot.project && <ProjectRequired/>}
    <div className="dashboard">{snapshot.project && !delegateModal && launchForm}
  {page === 'workspace' && snapshot.project && contexts.memory && <MemoryPanel key={snapshot.project + ":" + contexts.memory.id} project={snapshot.project} memory={contexts.memory}/>}
  </div>
  {snapshot.project && <AgentTree groups={groupSessions(contextSessions)} currentId={current?.id} select={id => void openFromHistory(id)}
    delegate={delegate} onDelete={requestDelete} closing={closing}/>}
  </div>{page === 'memory' && <MemoryLibrary key={snapshot.project ?? ''} project={snapshot.project} groups={contexts.groups} selected={contexts.selected} select={selectContext} memory={contexts.memory}/>}
  {page === 'workspace' || page === 'memory' ? null : page === 'skills' ? <><GithubSkillsImport disabled={busy} onImport={async repository => { const result = await window.arsenal.importGithubSkills(repository); setSnapshot(result.snapshot); return result; }} />{snapshot.skills.length === 0 ? <EmptyState title="Nenhuma skill disponível">Importe skills do GitHub para usá-las na próxima sessão.</EmptyState> : <div className="cards">{snapshot.skills.map(s => <article className="panel skill" key={s.id}><div className="skill-top"><div className="icon-box"><Blocks size={18}/></div><span className="badge">{s.scope}</span></div><h3>{s.name}</h3><p>{s.description || 'Skill local disponível neste workspace.'}</p><div className="skill-meta">{s.category} <span>·</span> {s.repository ?? s.id}</div>{s.usable ? <button className="skill-apply" disabled={busy} onClick={() => useSkill(s)}>Usar em uma sessão</button> : <p className="skill-unavailable">Sem instruções para sessão</p>}</article>)}</div>}</> : null}
  </div></div>
  {pendingDelete?.session.project === snapshot.project && pendingDelete && (() => {
    const { session, host, error } = pendingDelete;
    const deleting = closing.includes(session.id);
    return <ConfirmDialog host={host.defaultView && !host.defaultView.closed ? host : document}
      title="Excluir sessão permanentemente?" confirm="Excluir permanentemente" confirming="Excluindo…"
      className="session-delete-dialog" confirmClassName="session-delete-confirm"
      busy={deleting} confirmDisabled={busy} error={error}
      onCancel={() => setPendingDelete(undefined)} onConfirm={() => void deleteSession(session)}>
      <strong>{session.name} · {session.task || session.id.slice(0, 8)}</strong><br/>
      O histórico e o repasse da sessão no Agent Arsenal serão apagados de forma irreversível.
      {(!session.archived || session.live) && session.exitCode === undefined && ' A execução em andamento será encerrada.'}
      {session.mode === 'interactive' && ' Os subagentes vinculados serão preservados.'}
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
  <TerminalLayout onError={setError}>{host => (
  <section className="terminal-panel">
    {current && handoffDraft?.id === current.id && createPortal(<div className="delegate-backdrop">
      <div className="delegate-dialog" role="dialog" aria-modal="true" aria-label="Editar repasse da sessão">
        <HandoffEditor key={current.id} project={current.project} contextId={current.contextId} id={current.id}
          initialText={handoffDraft.text} close={() => setHandoffDraft(undefined)}/>
      </div>
    </div>, host.body)}
    {delegateModal && createPortal(<div className="delegate-backdrop" onClick={() => { if (!busy) setDelegateModal(false); }}>
      <div className="delegate-dialog" role="dialog" aria-modal="true" aria-label="Configurar subagente" onClick={event => event.stopPropagation()} onKeyDown={event => { if (event.key === 'Escape' && !busy) setDelegateModal(false); }}>
        <button type="button" className="delegate-close" aria-label="Fechar" disabled={busy} onClick={() => setDelegateModal(false)}><X size={18}/></button>
        {error && <p role="alert">{error}</p>}
        {launchForm}
      </div>
    </div>, host.body)}
    <div className="terminal-head">
      <div>
        <h2>Sessões <span>{sessionGroups.filter(group => group.root).length}</span></h2>
        {currentContext && <p className="terminal-context-name">{currentContext.name}</p>}
      </div>
      <div className="terminal-actions">
        {current?.delivery && <button type="button" onClick={() => void copyHandoff(current)}>
          {copiedHandoff === current.id ? 'Repasse copiado' : 'Copiar repasse'}
        </button>}
        {current && !current.archived && <button disabled={closing.includes(current.id)} onClick={() => current.exitCode === undefined ? setPendingClose(current) : void closeSession(current)}>
          <Square size={13}/> {closing.includes(current.id) ? 'Encerrando...' : current.exitCode === undefined ? 'Encerrar' : 'Fechar terminal'}
        </button>}
        {current && !current.archived && !current.integrated && current.mode === 'interactive' && current.driver && <button
          disabled={busy || closing.includes(current.id)} onClick={() => setPendingMigration(current)}>Abrir no modo integrado</button>}
        {current?.archived && current.mode === 'interactive' && current.driver && <>
          {(current.nativeResume || (current.driver === 'codex' && !current.integrated)) && <button disabled={busy} onClick={() => void resume(current, false)}>
            {current.nativeResume ? 'Retomar conversa' : 'Escolher conversa no Codex'}
          </button>}
          {!current.integrated && <button disabled={busy} onClick={() => setPendingMigration(current)}>Retomar integrado</button>}
          <button disabled={busy} onClick={() => void resume(current, true)}>Reabrir com memória</button>
        </>}
        {current?.archived && current.mode === 'background-subagent' && !current.workflowChild && current.driver && current.exitCode !== 0 && <>
          {current.nativeResume && <button disabled={busy || !orchestrators.some(agent => agent.id === current.parentId)} onClick={() => void resume(current, false)}>Retomar subagente</button>}
          <button disabled={busy || !orchestrators.some(agent => agent.id === current.parentId)} onClick={() => void resume(current, true)}>Reexecutar tarefa</button>
        </>}
        {current && <button type="button" onClick={() => setHandoffDraft({ id: current.id })}>Editar repasse</button>}
      </div>
    </div>
    <TerminalSessions groups={sessionGroups} current={current} delegate={openDelegate} select={selectAgent} closing={closing}
      activity={activity} close={session => void hideSession(session)}
      hiddenCount={hiddenSessions.length} hiddenRunning={hiddenSessions.some(isSessionRunning)}
      openHidden={() => setHiddenModal(true)}/>
    <HiddenSessionsDialog sessions={hiddenSessions} host={host.body.ownerDocument} closing={closing} busy={busy}
      open={hiddenModal} onClose={() => setHiddenModal(false)}
      onRestore={id => void openFromHistory(id)}
      onRestoreAll={ids => void restoreHiddenSessions(ids)}
      onDelete={requestDelete}
      onDeleteArchived={(targets, targetHost) => setPendingPurge({ sessions: targets, host: targetHost })}/>
    {pendingClose?.project === snapshot.project && pendingClose && <ConfirmDialog host={host}
      title="Encerrar sessão?" confirm="Encerrar sessão" onCancel={() => setPendingClose(undefined)}
      onConfirm={() => { setPendingClose(undefined); void closeSession(pendingClose); }}>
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
    {current && nextHandoff && <div className="terminal-handoff" role="status">
      <span>{unresolvedHandoffs.length === 1 ? '1 repasse disponível' : unresolvedHandoffs.length + ' repasses disponíveis'}</span>
      <button className="context-action" type="button" onClick={() => void openFromHistory(nextHandoff.id)}>Ver repasse</button>
      <button className="context-action" type="button" onClick={() => void copyHandoff(nextHandoff)}>
        {copiedHandoff === nextHandoff.id ? 'Repasse copiado' : 'Copiar repasse'}
      </button>
    </div>}
    {current && !current.archived && notices[current.id] && <div className="notice"><ShieldCheck size={15}/>Confira a possível solicitação de permissão no terminal.<button aria-label="Dispensar aviso" onClick={() => setNotices(previous => ({ ...previous, [current.id]: false }))}><X size={14}/></button></div>}
    {hasTerminalUsage && <TerminalUsage total={chat?.conversation?.usage?.total}/>}
    <div className={'terminal-body' + (hasConversation ? ' has-conversation' : '')}>
      {sessions.map(session => <Terminal key={session.terminalKey ?? session.id} session={session} active={rawVisible && !current?.archived && session.id === current?.id} host={host}/>)}
      {current?.archived && rawVisible && <ArchivedOutput key={current.id} session={current}/>}
      {current && hasConversation && <OrchestratorView key={'conversation-' + (current.terminalKey ?? current.id)} session={current}
        hasComposer={hasComposer}
        prepareHandoff={text => setHandoffDraft({ id: current.id, text })}
        conversation={chat?.conversation} error={chat?.error} raw={rawVisible} showRaw={value => setRawConversation(value ? current.id : '')}
        panel={chatPanel?.id === current.id ? chatPanel.panel : undefined} closePanel={() => setChatPanel(undefined)}
        resumable={resumable} resume={id => {
          const session = resumable.find(item => item.id === id);
          if (!session || busy) return;
          setChatPanel(undefined);
          if (session.archived) void resume(session, false, !session.integrated);
          else void openFromHistory(id);
        }} canRecover={canRecoverDraft} recover={messageId => recoverQueuedDraft(current.id, messageId)}/>}
      {!current && <div className="terminal-empty"><div className="empty-icon"><TerminalSquare size={25}/></div><strong>Pronto para começar</strong><p>{snapshot.project ? 'As sessões deste contexto aparecem aqui.' : 'Selecione um projeto para iniciar uma sessão.'}</p></div>}
    </div>
    {current?.archived && current.mode === 'background-subagent' && current.exitCode !== 0 && !orchestrators.some(agent => agent.id === current.parentId)
      && <div className="terminal-footer">Reabra o orquestrador original para retomar este subagente.</div>}
    {current?.mode === 'interactive' && !current.archived && current.exitCode === undefined && (current.integrated
      ? <OrchestratorComposer key={current.id} session={current} conversation={chat?.conversation} draft={draft}
        modelOpen={chatPanel?.id === current.id && chatPanel.panel === 'model'} closePanel={() => setChatPanel(undefined)}
        updateDraft={update => updateDraft(current.id, update)} delegate={task => openDelegate(current.id, task)}
        openPanel={panel => setChatPanel({ id: current.id, panel })} entries={chat?.conversation?.entries ?? []}
        running={activity[current.id]?.running ?? chat?.conversation?.running ?? false} recovering={recoveringDraft === current.id}
        autonomous={Boolean(chat?.conversation?.autonomous)}
        provider={current.driver}
        providers={snapshot.harnesses.filter(item => item.path || item.id === current.driver)}
        changingModel={Boolean(chat?.conversation?.changingModel)} changingProvider={Boolean(chat?.conversation?.changingProvider)}
        skills={snapshot.skills.filter(skill => skill.usable)}
        workflows={workflows} workflow={workflows.find(item => item.id === workflowSelections[current.id])?.id}
        selectWorkflow={id => setWorkflowSelections(previous => ({ ...previous, [current.id]: id }))}/>
      : <ContextFollowup key={current.id} sessionId={current.id}/>)}
    {!current?.integrated && <div className="terminal-footer terminal-status-footer"><span><ShieldCheck size={14}/> As permissões são controladas pelo CLI.</span><span>{current?.archived ? 'HISTÓRICO LOCAL' : current?.mode === 'background-subagent' ? 'SAÍDA DO SUBAGENTE' : 'PTY · LOCAL'}</span></div>}
  </section>
  )}</TerminalLayout>
  </div></main></div>;
}
createRoot(document.getElementById('root')!).render(<App/>);
