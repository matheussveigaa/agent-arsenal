import { GitBranch, Plus, X } from 'lucide-react';
import type { ReactNode } from 'react';
import type { AgentSession, SessionGroup } from './agents';
import type { SessionActivity } from './orchestrator';

function SessionDot({ session }: { session?: AgentSession }) {
  return <span className={session && !session.archived && session.exitCode === undefined ? 'tab-dot' : 'tab-dot stopped'}/>;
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
    {close && <button type="button" className="terminal-tab-close" disabled={closing} onClick={close}
      title={'Ocultar aba: ' + title} aria-label={'Ocultar aba: ' + title}><X size={13} aria-hidden="true"/></button>}
  </div>;
}

export function TerminalSessions({ groups, current, select, close, closing, delegate, activity }: {
  groups: SessionGroup[];
  current?: AgentSession;
  select(id: string): void;
  close(session: AgentSession): void;
  closing: string[];
  delegate(id: string): void;
  activity: Record<string, SessionActivity>;
}) {
  if (!groups.length) return null;
  const activeId = current?.mode === 'background-subagent' ? current.parentId ?? '' : current?.id;
  const activeGroup = groups.find(group => group.id === activeId);

  return <div className="terminal-session-navigation">
    <div className="terminal-session-row">
    <div className="tabs terminal-session-groups" role="group" aria-label="Sessões de orquestração">
      {groups.map(group => {
        const root = group.root;
        const target = root ?? group.children[0];
        const state = root && !root.archived && root.exitCode === undefined ? activity[root.id] : undefined;
        return <TerminalTab active={group === activeGroup} key={group.id} select={() => select(target.id)}
          title={root?.task || group.name} close={root ? () => close(root) : undefined} closing={closing.includes(target.id)}>
          <SessionDot session={root}/>
          {group.name}
          <small>{group.root ? group.root.task || group.id.slice(0, 8) : group.id ? 'terminal indisponível' : ''}</small>
          {state && (state.approvals > 0 || state.running || state.queued > 0) && <span className="terminal-branch-count">
            {state.approvals > 0 ? 'Aguardando permissão' : state.running ? 'Em execução' : 'Aguardando execução'}
            {state.queued > 0 && ' · ' + state.queued + ' na fila'}
          </span>}
          {group.children.length > 0 && <span className="terminal-branch-count">
            <GitBranch size={12}/> {group.children.length} {group.children.length === 1 ? 'subagente' : 'subagentes'}
          </span>}
        </TerminalTab>;
      })}
    </div>
    {activeGroup?.root && !activeGroup.root.archived && activeGroup.root.exitCode === undefined && !closing.includes(activeGroup.root.id) &&
      <button type="button" className="terminal-delegate" onClick={() => delegate(activeGroup.root!.id)}><Plus size={14} aria-hidden="true"/><span>Novo subagente</span></button>}
    </div>
    {!!activeGroup?.children.length && <div className="tabs terminal-session-members" role="group" aria-label="Terminais da sessão selecionada">
      {activeGroup.root && <button type="button" className={current?.id === activeGroup.root.id ? 'active' : ''}
        aria-pressed={current?.id === activeGroup.root.id} onClick={() => select(activeGroup.root!.id)}>Orquestrador</button>}
      {activeGroup.children.map(child => <TerminalTab active={current?.id === child.id} key={child.id}
        select={() => select(child.id)} title={child.task || child.name} close={() => close(child)} closing={closing.includes(child.id)}>
        <GitBranch size={13}/><SessionDot session={child}/>
        <span className="terminal-session-task">{child.task || child.name}</span>
        {child.interrupted ? <small>Interrompido</small> : child.exitCode !== undefined && child.exitCode !== 0 ? <small>Saída {child.exitCode}</small> : null}
      </TerminalTab>)}
    </div>}
  </div>;
}
