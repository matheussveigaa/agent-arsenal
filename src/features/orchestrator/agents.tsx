import { GitBranch, Network, PencilLine, Plus, TerminalSquare, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { ErrorAlert, Modal } from '../../shared/ui/ui';
import { normalizeCustomSessionTitle, SESSION_TITLE_LIMIT, summarizeSessionTitle } from '../../../shared/session-title.mjs';
import { TerminalSearch, textMatches } from '../terminal/terminal-search';
import type { Delivery } from './orchestrator';
import { providerIcons, type SessionModel } from './session-models';
import type { SessionWorktree } from '../../../shared/ipc';
import './agents.css';

export type AgentSession = {
  id: string;
  canvasId?: string;
  canvasRole?: 'terminal' | 'orchestrator';
  startedAt?: string;
  endedAt?: string;
  driver: string;
  name: string;
  mode: 'interactive' | 'background-subagent';
  skillName?: string;
  model?: string;
  effort?: string;
  effective?: SessionModel;
  integrated?: boolean;
  delivery?: Delivery;
  project: string;
  contextId: string;
  task: string;
  title?: string;
  customTitle?: string;
  parentId?: string;
  parentName?: string;
  exitCode?: number;
  archived?: boolean;
  interrupted?: boolean;
  nativeResume?: boolean;
  workflowChild?: boolean;
  live?: boolean;
  terminalKey?: string;
  worktree?: SessionWorktree;
};

export function sessionTitle(session: AgentSession) {
  return normalizeCustomSessionTitle(session.customTitle) || summarizeSessionTitle(session.title || session.task || '')
    || (session.integrated ? 'Nova conversa' : 'Terminal interativo');
}

export function RenameSessionDialog({ session, host, close }: { session: AgentSession; host: Document; close(): void }) {
  const [title, setTitle] = useState(() => sessionTitle(session));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const normalized = normalizeCustomSessionTitle(title);
  useEffect(() => {
    const owner = host.defaultView;
    const frame = owner?.requestAnimationFrame(() => { input.current?.focus(); input.current?.select(); });
    return () => { if (frame !== undefined) owner?.cancelAnimationFrame(frame); };
  }, [host]);

  async function save() {
    if (!normalized || busy) return;
    setBusy(true);
    setError('');
    try {
      await window.arsenal.renameAgent(session.project, session.contextId, session.id, normalized);
      close();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
      setBusy(false);
    }
  }

  return <Modal title="Renomear sessão" icon={<PencilLine size={17} aria-hidden="true"/>} host={host}
    className="session-rename-dialog" onClose={() => { if (!busy) close(); }}>
    <form className="grid gap-3" onSubmit={event => { event.preventDefault(); void save(); }}>
      <label className="ui-field">Título
        <input ref={input} value={title} disabled={busy} onChange={event => setTitle(event.currentTarget.value)}
          aria-describedby="session-title-limit"/>
      </label>
      <p id="session-title-limit" className="hint">Até {SESSION_TITLE_LIMIT} caracteres.</p>
      {error && <ErrorAlert>{error}</ErrorAlert>}
      <div className="ui-actions">
        <button type="button" className="ui-secondary" disabled={busy} onClick={close}>Cancelar</button>
        <button type="submit" className="primary ui-compact" disabled={busy || !normalized}>{busy ? 'Salvando…' : 'Salvar título'}</button>
      </div>
    </form>
  </Modal>;
}

export function SessionProviderIcon({ session }: { session: AgentSession }) {
  if (!Object.hasOwn(providerIcons, session.driver ?? '')) return null;
  return <span className={`session-provider-icon ${session.driver}`}
    role="img" title={session.name} aria-label={session.name}>{providerIcons[session.driver ?? '']}</span>;
}

export function subagentModelLabel(session: AgentSession) {
  const model = session.effective?.model ?? session.model;
  const effort = session.effective?.effort ?? session.effort;
  return `${model ?? 'Modelo padrão do provedor'} · esforço ${effort ?? 'padrão do provedor'}`;
}

export const isSessionRunning = (session: AgentSession) => (!session.archived || session.live) && session.exitCode === undefined;

export type SessionStatusTone = 'running' | 'handoff' | 'done' | 'error' | 'history';

export function sessionStatusTone(session: AgentSession): SessionStatusTone {
  if (session.delivery === 'failed' || session.interrupted) return 'error';
  if (session.delivery === 'pending' || session.delivery === 'sending') return 'handoff';
  if (session.delivery === 'answered') return 'done';
  if (isSessionRunning(session)) return 'running';
  if (session.archived && session.exitCode === undefined) return 'history';
  return session.exitCode === 0 ? 'done' : 'error';
}

export function sessionStatus(session: AgentSession) {
  if (session.delivery === 'answered') return 'Repasse respondido';
  if (session.delivery === 'sending') return 'Enviando repasse';
  if (session.delivery === 'pending') return 'Repasse disponível';
  if (session.delivery === 'failed') return 'Repasse sem resposta';
  if (session.interrupted) return 'Interrompido';
  if (isSessionRunning(session)) return 'Em execução';
  if (session.archived && session.exitCode === undefined) return 'Histórico';
  return session.exitCode === 0 ? 'Concluído' : 'Saída ' + session.exitCode;
}

export function groupSessions(sessions: AgentSession[]) {
  const groups = new Map<string, { id: string; name: string; root?: AgentSession; children: AgentSession[] }>();
  for (const root of sessions.filter(item => item.mode === 'interactive')) {
    groups.set(root.id, { id: root.id, name: root.name, root, children: [] });
  }
  for (const child of sessions.filter(item => item.mode === 'background-subagent')) {
    const id = child.parentId ?? '';
    if (!groups.has(id)) groups.set(id, { id, name: child.parentName ?? (id ? 'Orquestrador' : 'Subagentes sem vínculo'), children: [] });
    groups.get(id)!.children.push(child);
  }
  return [...groups.values()];
}

export type SessionGroup = ReturnType<typeof groupSessions>[number];

export function DeleteSessionButton({ session, disabled, onDelete }: {
  session: AgentSession;
  disabled: boolean;
  onDelete(session: AgentSession, host: Document): void;
}) {
  const label = 'Excluir permanentemente';
  return <button type="button" className="session-delete" disabled={disabled}
    title={label} aria-label={`${label} · ${session.name} · ${session.task || session.id.slice(0, 8)}`}
    onClick={event => onDelete(session, event.currentTarget.ownerDocument)}><Trash2 size={15} aria-hidden="true"/></button>;
}

type AgentTreeFilter = 'all' | 'running' | 'handoff';

export function AgentTree({ groups, currentId, select, delegate, onDelete, closing }: {
  groups: SessionGroup[];
  currentId?: string;
  select(id: string): void;
  delegate(id: string): void;
  onDelete(session: AgentSession, host: Document): void;
  closing: string[];
}) {
  const [filter, setFilter] = useState<AgentTreeFilter>('all');
  const allSessions = groups.flatMap(group => [...(group.root ? [group.root] : []), ...group.children]);
  const runningCount = allSessions.filter(isSessionRunning).length;
  const handoffCount = allSessions.filter(session => Boolean(session.delivery)).length;

  const filteredGroups = filter === 'all' ? groups : groups.map(group => {
    const matches = (session: AgentSession) => filter === 'running' ? isSessionRunning(session) : Boolean(session.delivery);
    const rootMatches = group.root ? matches(group.root) : false;
    const matchingChildren = group.children.filter(matches);
    if (!rootMatches && !matchingChildren.length) return null;
    return { ...group, children: matchingChildren };
  }).filter((group): group is SessionGroup => Boolean(group));

  function openSession(session: AgentSession) {
    const tone = sessionStatusTone(session);
    return <div className="agent-session-row"><button className="agent-open" type="button" aria-pressed={currentId === session.id}
      disabled={closing.includes(session.id)} onClick={() => select(session.id)}>
      {session.driver ? <SessionProviderIcon session={session}/> : <TerminalSquare size={15} aria-hidden="true"/>}
      <span className="agent-session-details"><strong title={sessionTitle(session)}>{sessionTitle(session)}</strong>
        {session.mode === 'background-subagent' ? (() => {
          const subtitle = subagentModelLabel(session);
          return <small title={subtitle}>{subtitle}</small>;
        })() : (session.model || session.effort) && (() => {
          const subtitle = [session.model ?? 'Modelo padrão', session.effort].filter(Boolean).join(' · ');
          return <small title={subtitle}>{subtitle}</small>;
        })()}</span>
      {session.worktree?.branch && <span className="worktree-badge" title={`Worktree: ${session.worktree.branch}`}>
        <GitBranch size={11} aria-hidden="true"/> {session.worktree.branch}
      </span>}
      <span className={`agent-status tone-${tone}` + (isSessionRunning(session) ? ' running' : '')}>
        {tone === 'running' && <i className="agent-status-dot" aria-hidden="true"/>}
        {sessionStatus(session)}
      </span>
    </button><DeleteSessionButton session={session} disabled={closing.includes(session.id)} onDelete={onDelete}/></div>;
  }

  return <section className="panel agent-tree" aria-label="Orquestração do contexto">
    <div className="agent-tree-heading">
      <div className="agent-tree-title">
        <h2><Network size={18}/> Orquestração do contexto</h2>
        <span>{groups.filter(group => group.root && isSessionRunning(group.root)).length} orquestradores e {groups.flatMap(group => group.children).filter(isSessionRunning).length} subagentes em execução</span>
      </div>
      {groups.length > 0 && <div className="agent-tree-filters ui-selector" role="group" aria-label="Filtrar sessões">
        <button type="button" aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>Todas ({allSessions.length})</button>
        <button type="button" aria-pressed={filter === 'running'} onClick={() => setFilter('running')}>Em execução ({runningCount})</button>
        <button type="button" aria-pressed={filter === 'handoff'} onClick={() => setFilter('handoff')}>Com repasse ({handoffCount})</button>
      </div>}
    </div>
    {!groups.length && <div className="agent-tree-empty">
      <div className="agent-tree-empty-icon"><Network size={18} aria-hidden="true"/></div>
      <div>
        <strong>Nenhuma sessão neste contexto</strong>
        <p>Abra um orquestrador acima para iniciar o trabalho e lançar subagentes vinculados.</p>
      </div>
    </div>}
    {groups.length > 0 && !filteredGroups.length && <p className="agent-tree-filter-empty">Nenhuma sessão corresponde ao filtro selecionado.</p>}
    {filteredGroups.map(group => <div className="agent-branch" key={group.id}>
      <div className="agent-root">
        <div className="agent-root-label">
          <span>{group.id ? 'Orquestrador' : 'Sessões anteriores'}</span>
          {group.root && !group.root.archived && group.root.exitCode === undefined &&
            <button type="button" className="context-action" disabled={closing.includes(group.root.id)} onClick={() => delegate(group.root!.id)}><Plus size={15}/> Novo subagente</button>}
        </div>
        {group.root ? openSession(group.root) : <p className="agent-root-closed">{group.id ? group.name + ' · terminal fechado' : group.name}</p>}
      </div>
      {group.children.length > 0 && <ul className="agent-children">
        {group.children.map(child => <li key={child.id}>
          <GitBranch size={15} aria-hidden="true"/>
          <div><span className="agent-role">Subagente</span>{openSession(child)}</div>
        </li>)}
      </ul>}
    </div>)}
  </section>;
}

export function ArchivedOutput({ session }: { session: AgentSession }) {
  const [output, setOutput] = useState<{ output: string; result: string }>();
  const [error, setError] = useState('');
  const [searching, setSearching] = useState(false);
  const [selection, setSelection] = useState<{ start: number; length: number }>();
  const index = useRef(0);
  const mark = useRef<HTMLElement>(null);
  const findButton = useRef<HTMLButtonElement>(null);
  const text = output ? [output.result, output.output].filter(Boolean).join('\n\n') : '';

  function search(query: string, step: number) {
    const matches = textMatches(text, query);
    index.current = !step || !matches.length ? 0 : (index.current + step + matches.length) % matches.length;
    setSelection(matches.length ? { start: matches[index.current], length: query.length } : undefined);
    return { index: index.current, count: matches.length };
  }
  useEffect(() => { mark.current?.scrollIntoView({ block: 'nearest' }); }, [selection]);
  useEffect(() => {
    let mounted = true;
    setOutput(undefined);
    setError('');
    setSearching(false);
    setSelection(undefined);
    window.arsenal.readAgentArchive(session.project, session.contextId, session.id)
      .then(result => { if (mounted) { setError(''); setOutput(result); } })
      .catch(failure => { if (mounted) setError(failure instanceof Error ? failure.message : String(failure)); });
    return () => { mounted = false; };
  }, [session.project, session.contextId, session.id]);
  return <div className="archived-output" onKeyDown={event => {
    if (event.ctrlKey && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'f' && text) {
      event.preventDefault();
      setSearching(true);
    }
  }} tabIndex={0}>
    {error ? <ErrorAlert>{error}</ErrorAlert> : !output ? <p>Carregando histórico…</p> : <>
      {text && (searching
        ? <TerminalSearch search={search} close={() => { setSearching(false); setSelection(undefined); requestAnimationFrame(() => findButton.current?.focus()); }}/>
        : <button ref={findButton} className="terminal-find" type="button" title="Ctrl+F" onClick={() => setSearching(true)}>Buscar na saída</button>)}
      {text ? <pre>{selection ? <>
        {text.slice(0, selection.start)}
        <mark ref={mark}>{text.slice(selection.start, selection.start + selection.length)}</mark>
        {text.slice(selection.start + selection.length)}
      </> : text}</pre> : <p>Não há saída de terminal arquivada para esta sessão.</p>}
    </>}
  </div>;
}
