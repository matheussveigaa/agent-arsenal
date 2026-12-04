import { GitBranch, Network, Plus, TerminalSquare } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { Delivery } from './orchestrator';
import './agents.css';

export type AgentSession = {
  id: string;
  driver: string;
  name: string;
  mode: 'interactive' | 'background-subagent';
  skillName?: string;
  model?: string;
  effort?: string;
  integrated?: boolean;
  delivery?: Delivery;
  project: string;
  contextId: string;
  task: string;
  parentId?: string;
  parentName?: string;
  exitCode?: number;
  archived?: boolean;
  interrupted?: boolean;
  nativeResume?: boolean;
  terminalKey?: string;
};

function status(session: AgentSession) {
  if (session.delivery === 'answered') return 'Repasse respondido';
  if (session.delivery === 'sending') return 'Enviando repasse';
  if (session.delivery === 'pending') return 'Repasse disponível';
  if (session.delivery === 'failed') return 'Repasse sem resposta';
  if (session.interrupted) return 'Interrompido';
  if (session.archived && session.exitCode === undefined) return 'Histórico';
  if (session.exitCode === undefined) return 'Em execução';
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

export function AgentTree({ groups, currentId, select, delegate }: {
  groups: SessionGroup[];
  currentId?: string;
  select(id: string): void;
  delegate(id: string): void;
}) {
  const running = (session: AgentSession) => !session.archived && session.exitCode === undefined;

  function openSession(session: AgentSession) {
    return <button className="agent-open" type="button" aria-pressed={currentId === session.id} onClick={() => select(session.id)}>
      <TerminalSquare size={15} aria-hidden="true"/>
      <span><strong>{session.name}</strong><small>{session.task || 'Terminal interativo'}</small>
        {(session.model || session.effort) && <small>{[session.model ?? 'Modelo padrão', session.effort].filter(Boolean).join(' · ')}</small>}</span>
      <span className={!session.archived && session.exitCode === undefined ? 'agent-status running' : 'agent-status'}>{status(session)}</span>
    </button>;
  }

  return <section className="panel agent-tree" aria-label="Orquestração do contexto">
    <div className="agent-tree-heading">
      <h2><Network size={18}/> Orquestração do contexto</h2>
      <span>{groups.filter(group => group.root && running(group.root)).length} orquestradores e {groups.flatMap(group => group.children).filter(running).length} subagentes em execução</span>
    </div>
    {!groups.length && <p>Abra um orquestrador neste contexto para lançar subagentes vinculados.</p>}
    {groups.map(group => <div className="agent-branch" key={group.id}>
      <div className="agent-root">
        <div className="agent-root-label">
          <span>{group.id ? 'Orquestrador' : 'Sessões anteriores'}</span>
          {group.root && !group.root.archived && group.root.exitCode === undefined &&
            <button type="button" className="context-action" onClick={() => delegate(group.root!.id)}><Plus size={15}/> Novo subagente</button>}
        </div>
        {group.root ? openSession(group.root) : <p>{group.id ? group.name + ' · terminal fechado' : group.name}</p>}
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
  useEffect(() => {
    let mounted = true;
    window.arsenal.readAgentArchive(session.project, session.contextId, session.id)
      .then(result => { if (mounted) setOutput(result); })
      .catch(failure => { if (mounted) setError(failure instanceof Error ? failure.message : String(failure)); });
    return () => { mounted = false; };
  }, [session.project, session.contextId, session.id]);
  return <div className="archived-output">
    {error ? <p role="alert">{error}</p> : !output ? <p>Carregando histórico…</p> : <>
      {output.result && <pre>{output.result}</pre>}
      {output.output ? <pre>{output.output}</pre> : !output.result && <p>Não há saída de terminal arquivada para esta sessão.</p>}
    </>}
  </div>;
}
