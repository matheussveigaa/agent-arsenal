import { EmptyState, ErrorAlert, Modal } from '../../shared/ui/ui';
import { PagedList } from '../../shared/ui/paged-list';
import { SegmentedControl, StatusBadge } from '../../shared/ui/patterns';
import { Clock, GitBranch, Network, PencilLine, Plus, TerminalSquare, Trash2, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { normalizeCustomSessionTitle, SESSION_TITLE_LIMIT, summarizeSessionTitle } from '../../../shared/session-title.mjs';
import { TerminalSearch, textMatches } from '../terminal/terminal-search';
import type { Delivery } from './orchestrator';
import type { SessionModel } from './session-models';
import { ProviderIcon } from '../../shared/ui/providers';
import type { SessionWorktree, SubagentQueuePendingItem } from '../../../shared/ipc';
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
  return <ProviderIcon id={session.driver ?? ''} displayName={session.name} decorative={false}
    className={'session-provider-icon ' + (session.driver ?? '')}/>;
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

export function formatSubagentQueueReason(item: SubagentQueuePendingItem, limit?: number) {
  if (item.waitReason === 'slot_limit') {
    return limit ? `Aguardando vaga (${limit}/${limit} em uso)` : 'Aguardando vaga na fila';
  }
  const blockers = (item.blockedBy ?? []).map(entry => entry.task || entry.id).filter(Boolean).slice(0, 2);
  if (blockers.length) return `Conflito de escopo · ${blockers.join(', ')}`;
  return 'Aguardando liberação do escopo';
}

export function AgentTree({ groups, currentId, select, delegate, onDelete, closing, queuedSubagents = [], queueLimit, onCancelQueued }: {
  groups: SessionGroup[];
  currentId?: string;
  select(id: string): void;
  delegate(id: string): void;
  onDelete(session: AgentSession, host: Document): void;
  closing: string[];
  queuedSubagents?: SubagentQueuePendingItem[];
  queueLimit?: number;
  onCancelQueued?(id: string): void;
}) {
  const [filter, setFilter] = useState<AgentTreeFilter>('all');
  const allSessions = groups.flatMap(group => [...(group.root ? [group.root] : []), ...group.children]);
  const runningCount = allSessions.filter(isSessionRunning).length;
  const queuedCount = queuedSubagents.length;
  const handoffCount = allSessions.filter(session => Boolean(session.delivery)).length;
  const queuedByParent = new Map<string, SubagentQueuePendingItem[]>();
  for (const item of queuedSubagents) {
    const key = item.parentId ?? '';
    const list = queuedByParent.get(key) ?? [];
    list.push(item);
    queuedByParent.set(key, list);
  }

  const filteredGroups = filter === 'all' ? groups : groups.map(group => {
    const matches = (session: AgentSession) => filter === 'running' ? isSessionRunning(session) : Boolean(session.delivery);
    const rootMatches = group.root ? matches(group.root) : false;
    const matchingChildren = group.children.filter(matches);
    const hasQueued = filter === 'running' && (queuedByParent.get(group.id)?.length ?? 0) > 0;
    if (!rootMatches && !matchingChildren.length && !hasQueued) return null;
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
      <StatusBadge className={`agent-status tone-${tone}` + (isSessionRunning(session) ? ' running' : '')}>
        {tone === 'running' && <i className="agent-status-dot" aria-hidden="true"/>}
        {sessionStatus(session)}
      </StatusBadge>
    </button><DeleteSessionButton session={session} disabled={closing.includes(session.id)} onDelete={onDelete}/></div>;
  }

  return <section className="panel agent-tree" aria-label="Orquestração do contexto">
    <div className="agent-tree-heading">
      <div className="agent-tree-title">
        <h2><Network size={18}/> Orquestração do contexto</h2>
        <span>{groups.filter(group => group.root && isSessionRunning(group.root)).length} orquestradores e {groups.flatMap(group => group.children).filter(isSessionRunning).length} subagentes em execução{queuedCount > 0 ? ` · ${queuedCount} na fila` : ''}</span>
      </div>
      {groups.length > 0 && <SegmentedControl<AgentTreeFilter> className="agent-tree-filters" label="Filtrar sessões"
        value={filter} onChange={setFilter} options={[
          { value: 'all', label: 'Todas (' + (allSessions.length + queuedCount) + ')' },
          { value: 'running', label: 'Em execução (' + (runningCount + queuedCount) + ')' },
          { value: 'handoff', label: 'Com repasse (' + handoffCount + ')' },
        ]}/>}
    </div>
    {!groups.length && <EmptyState density="plain" className="agent-tree-empty" title="Nenhuma sessão neste contexto"
      icon={<Network size={18}/>}>
      Abra um orquestrador acima para iniciar o trabalho e lançar subagentes vinculados.
    </EmptyState>}
    {groups.length > 0 && !filteredGroups.length && <p role="status" className="agent-tree-filter-empty">Nenhuma sessão corresponde ao filtro selecionado.</p>}
    <PagedList items={filteredGroups} pageSize={30} resetKey={filter} label="grupos de sessões" render={group => <div className="agent-branch" key={group.id}>
      <div className="agent-root">
        <div className="agent-root-label">
          <span>{group.id ? 'Orquestrador' : 'Sessões anteriores'}</span>
          {group.root && !group.root.archived && group.root.exitCode === undefined &&
            <button type="button" className="context-action" disabled={closing.includes(group.root.id)} onClick={() => delegate(group.root!.id)}><Plus size={15}/> Novo subagente</button>}
        </div>
        {group.root ? openSession(group.root) : <p className="agent-root-closed">{group.id ? group.name + ' · terminal fechado' : group.name}</p>}
      </div>
      {(group.children.length > 0 || (filter !== 'handoff' && (queuedByParent.get(group.id)?.length ?? 0) > 0)) && <ul className="agent-children">
        {filter !== 'handoff' && (queuedByParent.get(group.id) ?? []).map(item => {
          const reason = formatSubagentQueueReason(item, queueLimit);
          return <li key={'queued-' + (item.id ?? item.position)} className="agent-queued-item">
            <Clock size={15} aria-hidden="true"/>
            <div>
              <span className="agent-role">Subagente na fila · #{item.position}</span>
              <div className="agent-session-row">
                <div className="agent-open agent-queued-card" title={reason}>
                  {item.driver ? <ProviderIcon id={item.driver} displayName={item.driver} decorative={false} className={'session-provider-icon ' + item.driver}/> : <TerminalSquare size={15} aria-hidden="true"/>}
                  <span className="agent-session-details">
                    <strong title={item.task || 'Subagente'}>{item.task || 'Subagente'}</strong>
                    <small title={reason}>{reason}</small>
                  </span>
                  <StatusBadge className="agent-status tone-handoff">Na fila</StatusBadge>
                </div>
                {item.id && onCancelQueued && <button type="button" className="session-delete"
                  title="Cancelar subagente na fila"
                  aria-label={`Cancelar subagente na fila · ${item.task || item.id.slice(0, 8)}`}
                  onClick={() => onCancelQueued(item.id!)}><X size={15} aria-hidden="true"/></button>}
              </div>
            </div>
          </li>;
        })}
        {group.children.map(child => <li key={child.id}>
          <GitBranch size={15} aria-hidden="true"/>
          <div><span className="agent-role">Subagente</span>{openSession(child)}</div>
        </li>)}
      </ul>}
    </div>}/>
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
