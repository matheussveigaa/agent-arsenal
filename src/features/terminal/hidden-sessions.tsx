import { Eye, GitBranch, TerminalSquare, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Modal, SearchField } from '../../shared/ui/ui';
import { PagedList } from '../../shared/ui/paged-list';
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
  const search = useRef<HTMLInputElement>(null);
  const visible = open && sessions.length > 0;

  useEffect(() => {
    if (open && sessions.length === 0) onClose();
  }, [open, sessions.length, onClose]);

  useEffect(() => {
    if (!visible) setQuery('');
  }, [visible]);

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

  return <Modal className="delegate-dialog terminal-hidden-dialog" host={host} onClose={onClose}
    title={'Abas ocultas (' + sessions.length + ')'} label="Abas ocultas" initialFocus={search}
    returnFocus={() => host.querySelector<HTMLElement>('.terminal-tab-select[aria-pressed="true"], .terminal-placement button')}
    description={runningCount > 0
      ? runningCount + ' em execução · ' + (sessions.length - runningCount) + ' inativas'
      : sessions.length + (sessions.length === 1 ? ' sessão oculta' : ' sessões ocultas') + ' neste contexto'}>
        <div className="terminal-hidden-toolbar">
          <SearchField className="terminal-hidden-search" ref={search} value={query} onChange={setQuery}
            placeholder="Filtrar por título, provedor ou modelo..." label="Filtrar abas ocultas"/>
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
          <PagedList items={groups} pageSize={30} resetKey={trimmed} label="grupos de sessões" render={group => (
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
          )}/>
        </div>
  </Modal>;
}
