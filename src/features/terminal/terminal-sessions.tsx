import { IconButton } from '../../shared/ui/ui';
import { EyeOff, GitBranch, Plus, X } from 'lucide-react';
import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { SessionProviderIcon, sessionTitle, subagentModelLabel, type AgentSession, type SessionGroup } from '../orchestrator/agents';
import type { SessionActivity } from '../orchestrator/orchestrator';

function SessionDot({ session, running }: { session?: AgentSession; running?: boolean }) {
  const live = session && !session.archived && session.exitCode === undefined;
  const status = !live ? ' stopped' : running ? ' working' : '';
  return <span className={'tab-dot' + status} aria-hidden="true"/>;
}

function TerminalTab({ children, active, title, select, close, closing }: {
  children: ReactNode;
  active: boolean;
  title: string;
  select(): void;
  close?: () => void;
  closing?: boolean;
}) {
  return <div className={'terminal-tab' + (active ? ' active' : '')}>
    <button type="button" className="terminal-tab-select" aria-pressed={active} title={title} onClick={select}>{children}</button>
    {close && <IconButton variant="quiet" className="terminal-tab-close" disabled={closing} onClick={close}
      label={'Ocultar aba: ' + title}><X size={13}/></IconButton>}
  </div>;
}

export function TerminalSessions({ groups, current, select, close, closing, delegate, activity, hiddenCount = 0, hiddenRunning = false, openHidden }: {
  groups: SessionGroup[];
  current?: AgentSession;
  select(id: string): void;
  close(session: AgentSession): void;
  closing: string[];
  delegate(id: string): void;
  activity: Record<string, SessionActivity>;
  hiddenCount?: number;
  hiddenRunning?: boolean;
  openHidden?: () => void;
}) {
  const navigation = useRef<HTMLDivElement>(null);
  const activeId = current?.mode === 'background-subagent' ? current.parentId ?? '' : current?.id;
  const activeGroup = groups.find(group => group.id === activeId);
  const groupId = activeGroup?.id;
  const sessionId = current?.id;
  const groupCount = groups.length;
  const memberCount = activeGroup?.children.length;

  useLayoutEffect(() => {
    const container = navigation.current;
    if (!container) return;
    const rows = container.querySelectorAll<HTMLDivElement>('.tabs');
    if (!rows.length) return;
    const owner = rows[0].ownerDocument.defaultView ?? window;
    function reveal() {
      for (const row of rows) {
        const selected = row.querySelector<HTMLButtonElement>('button[aria-pressed="true"]');
        if (!selected) continue;
        const tab = selected.closest('.terminal-tab') ?? selected;
        const bounds = row.getBoundingClientRect();
        const target = tab.getBoundingClientRect();
        let offset = 0;
        if (target.width >= row.clientWidth || target.left < bounds.left) offset = target.left - bounds.left;
        else if (target.right > bounds.left + row.clientWidth) offset = target.right - bounds.left - row.clientWidth;
        if (offset) row.scrollBy({ left: offset, behavior: 'instant' });
      }
    }
    const observer = new owner.ResizeObserver(reveal);
    rows.forEach(row => observer.observe(row));
    reveal();
    return () => observer.disconnect();
  }, [groupId, sessionId, groupCount, memberCount]);

  if (!groups.length && !hiddenCount) return null;

  return <div className="terminal-session-navigation" ref={navigation}>
    <div className="terminal-session-row">
    <div className="tabs terminal-session-groups" role="group" aria-label="Sessões de orquestração">
      {groups.map(group => {
        const root = group.root;
        const target = root ?? group.children[0];
        const state = root && !root.archived && root.exitCode === undefined ? activity[root.id] : undefined;
        const title = root ? sessionTitle(root) : group.id ? 'Orquestrador indisponível' : group.name;
        return <TerminalTab active={group === activeGroup} key={group.id} select={() => select(target.id)}
          title={title} close={root ? () => close(root) : undefined} closing={closing.includes(target.id)}>
          <SessionDot session={root} running={state?.running && !state.approvals && !state.questions}/>
          {root && <SessionProviderIcon session={root}/>}
          <span className="terminal-session-task">{title}</span>
          {state && (state.approvals > 0 || state.questions || state.running || state.queued > 0) && <span className="terminal-branch-count">
            {state.approvals > 0 ? 'Aguardando permissão' : state.questions ? 'Aguardando resposta' : state.running ? 'Em execução' : 'Aguardando execução'}
            {state.queued > 0 && ' · ' + state.queued + ' na fila'}
          </span>}
          {group.children.length > 0 && <span className="terminal-branch-count">
            <GitBranch size={12}/> {group.children.length} {group.children.length === 1 ? 'subagente' : 'subagentes'}
          </span>}
        </TerminalTab>;
      })}
    </div>
    {activeGroup?.root && !activeGroup.root.archived && activeGroup.root.exitCode === undefined && !closing.includes(activeGroup.root.id) &&
      <button type="button" className="terminal-delegate" aria-label="Novo subagente" title="Novo subagente" onClick={() => delegate(activeGroup.root!.id)}><Plus size={14} aria-hidden="true"/><span>Novo subagente</span></button>}
    {hiddenCount > 0 && openHidden && (
      <button type="button" className="terminal-hidden-trigger" onClick={openHidden}
        title="Abrir gerenciador de abas ocultas" aria-label={`Abas ocultas (${hiddenCount})`}>
        {hiddenRunning ? <span className="tab-dot working" aria-hidden="true"/> : <EyeOff size={13} aria-hidden="true"/>}
        <span>Ocultas ({hiddenCount})</span>
      </button>
    )}
    </div>
    {!!activeGroup?.children.length && <div className="tabs terminal-session-members" role="group" aria-label="Terminais da sessão selecionada">
      {activeGroup.root && <TerminalTab active={current?.id === activeGroup.root.id}
        select={() => select(activeGroup.root!.id)} title="Orquestrador">Orquestrador</TerminalTab>}
      {activeGroup.children.map(child => <TerminalTab active={current?.id === child.id} key={child.id}
        select={() => select(child.id)} title={`${sessionTitle(child)} · ${subagentModelLabel(child)}`} close={() => close(child)} closing={closing.includes(child.id)}>
        <GitBranch size={13}/><SessionDot session={child} running={activity[child.id]?.running ?? Boolean(child.live)}/><SessionProviderIcon session={child}/>
        <span className="terminal-session-task">{sessionTitle(child)}</span>
        <small className="terminal-session-model">{subagentModelLabel(child)}</small>
        {child.interrupted ? <small>Interrompido</small> : child.exitCode !== undefined && child.exitCode !== 0 ? <small>Saída {child.exitCode}</small> : null}
      </TerminalTab>)}
    </div>}
  </div>;
}
