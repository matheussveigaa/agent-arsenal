import { Eye, GitBranch, Search, TerminalSquare, Trash2, X } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  DeleteSessionButton,
  SessionProviderIcon,
  groupSessions,
  isSessionRunning,
  sessionStatus,
  sessionTitle,
  subagentModelLabel,
  type AgentSession,
} from '../orchestrator/agents';
import { textMatches } from './terminal-search';

function sessionMeta(session: AgentSession) {
  if (session.mode === 'background-subagent') return subagentModelLabel(session);
  const parts = [session.model ?? 'Modelo padrão', session.effort].filter(Boolean);
  return parts.join(' · ');
}

function matchesQuery(session: AgentSession, query: string) {
  if (!query) return true;
  const haystack = [
    sessionTitle(session),
    session.name,
    session.driver,
    session.parentName ?? '',
    sessionMeta(session),
  ].join(' ');
  return textMatches(haystack, query).length > 0;
}

export function HiddenSessionsDialog({
  sessions,
  host,
  closing,
  busy,
  open,
  onClose,
  onRestore,
  onRestoreAll,
  onDelete,
  onDeleteArchived,
}: {
  sessions: AgentSession[];
  host: Document;
  closing: string[];
  busy: boolean;
  open: boolean;
  onClose(): void;
  onRestore(id: string): void;
  onRestoreAll(ids: string[]): void;
  onDelete(session: AgentSession, host: Document): void;
  onDeleteArchived(sessions: AgentSession[], host: Document): void;
}) {
  const [query, setQuery] = useState('');
  const dialog = useRef<HTMLDialogElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const visible = open && sessions.length > 0;

  useEffect(() => {
    if (open && sessions.length === 0) onClose();
  }, [open, sessions.length, onClose]);

  useLayoutEffect(() => {
    if (!visible) {
      setQuery('');
      return;
    }
    const element = dialog.current!;
    element.showModal();
    search.current?.focus();
    return () => element.close();
  }, [host, visible]);

  if (!visible) return null;

  const trimmed = query.trim();
  const sorted = [...sessions].sort((a, b) => Number(isSessionRunning(b)) - Number(isSessionRunning(a)));
  const filtered = sorted.filter(session => matchesQuery(session, trimmed));
  const groups = groupSessions(filtered);
  const runningCount = sessions.filter(isSessionRunning).length;
  const archivedFiltered = filtered.filter(session => session.archived && !isSessionRunning(session) && !closing.includes(session.id));
  const restorableIds = filtered.filter(session => !closing.includes(session.id)).map(session => session.id);

  function renderSessionRow(session: AgentSession) {
    const isClosing = closing.includes(session.id);
    const meta = sessionMeta(session);
    return <div className="agent-session-row">
      <button type="button" className="agent-open terminal-hidden-open" disabled={isClosing}
        onClick={() => { onRestore(session.id); onClose(); }}>
        {session.driver ? <SessionProviderIcon session={session}/> : <TerminalSquare size={15} aria-hidden="true"/>}
        <span className="agent-session-details">
          <strong title={sessionTitle(session)}>{sessionTitle(session)}</strong>
          {meta && <small title={meta}>{meta}</small>}
        </span>
        <span className={isSessionRunning(session) ? 'agent-status running' : 'agent-status'}>
          {sessionStatus(session)}
        </span>
      </button>
      <DeleteSessionButton session={session} disabled={busy || isClosing} onDelete={onDelete}/>
    </div>;
  }

  return createPortal(
      <dialog ref={dialog} className="delegate-dialog terminal-hidden-dialog"
        aria-label="Abas ocultas"
        onCancel={event => { event.preventDefault(); onClose(); }}
        onClick={event => {
          if (event.target !== event.currentTarget) return;
          const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect();
          if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) onClose();
        }}>
        <div className="terminal-hidden-header">
          <div>
            <h3>Abas ocultas ({sessions.length})</h3>
            <p className="terminal-hidden-subtitle">
              {runningCount > 0
                ? `${runningCount} em execução · ${sessions.length - runningCount} ${sessions.length - runningCount === 1 ? 'inativa' : 'inativas'}`
                : `${sessions.length} ${sessions.length === 1 ? 'sessão oculta' : 'sessões ocultas'} neste contexto`}
            </p>
          </div>
          <button type="button" className="delegate-close" aria-label="Fechar" onClick={onClose}>
            <X size={18}/>
          </button>
        </div>

        <div className="terminal-hidden-toolbar">
          <label className="terminal-hidden-search">
            <Search size={14} aria-hidden="true"/>
            <input ref={search} type="search" value={query}
              placeholder="Filtrar por título, provedor ou modelo..."
              aria-label="Filtrar abas ocultas"
              onChange={event => setQuery(event.target.value)}/>
          </label>
          <div className="terminal-hidden-batch">
            <button type="button" className="context-action" disabled={busy || !restorableIds.length}
              onClick={() => { onRestoreAll(restorableIds); onClose(); }}>
              <Eye size={13} aria-hidden="true"/>
              {trimmed ? `Restaurar filtradas (${restorableIds.length})` : 'Restaurar todas'}
            </button>
            {archivedFiltered.length > 0 && (
              <button type="button" className="terminal-hidden-purge" disabled={busy}
                onClick={() => onDeleteArchived(archivedFiltered, host)}>
                <Trash2 size={13} aria-hidden="true"/>
                Excluir arquivadas ({archivedFiltered.length})
              </button>
            )}
          </div>
        </div>

        <div className="terminal-hidden-list">
          {!groups.length && (
            <p className="terminal-hidden-empty">Nenhuma aba oculta corresponde a "{trimmed}".</p>
          )}
          {groups.map(group => (
            <div className="agent-branch" key={group.id || 'unlinked'}>
              {group.root ? (
                <>
                  <div className="agent-root-label"><span>Orquestrador</span></div>
                  {renderSessionRow(group.root)}
                </>
              ) : (
                <div className="agent-root-label">
                  <span>{group.id ? `Subagentes de ${group.name}` : 'Subagentes sem vínculo'}</span>
                </div>
              )}
              {group.children.length > 0 && (
                <ul className="agent-children">
                  {group.children.map(child => (
                    <li key={child.id}>
                      <GitBranch size={15} aria-hidden="true"/>
                      <div>
                        <span className="agent-role">Subagente</span>
                        {renderSessionRow(child)}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ))}
        </div>
      </dialog>,
    host.body,
  );
}
