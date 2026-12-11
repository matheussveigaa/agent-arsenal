import { ArrowLeft, Network } from 'lucide-react';
import { useLayoutEffect, useRef, type Ref } from 'react';
import { SessionProviderIcon, sessionTitle, type AgentSession, type SessionGroup } from './agents';
import { canvasStatus } from './agent-canvas-model';
import type { SessionActivity } from './orchestrator';
import './agent-canvas.css';

export function AgentCanvas({ group, currentId, closing, activity, chatTarget, closeButton, select, close }: {
  group: SessionGroup;
  currentId: string;
  closing: string[];
  activity: Record<string, SessionActivity>;
  chatTarget: Ref<HTMLDivElement>;
  closeButton: Ref<HTMLButtonElement>;
  select(id: string, card: HTMLButtonElement): void;
  close(): void;
}) {
  const currentCard = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    currentCard.current?.scrollIntoView({ block: 'nearest' });
  }, [currentId]);

  function card(session: AgentSession) {
    const title = sessionTitle(session);
    const selected = currentId === session.id;
    const { tone, label } = canvasStatus(session, activity[session.id]);
    return <article ref={selected ? currentCard : undefined} className="agent-canvas-card" aria-label={title}>
      <button type="button" className="agent-canvas-card-select" aria-expanded={selected}
        disabled={closing.includes(session.id)} onClick={event => select(session.id, event.currentTarget)}>
        <span className="agent-canvas-card-meta">
          <SessionProviderIcon session={session}/>
          {session.mode === 'interactive' ? 'Orquestrador' : 'Subagente'} · {session.name}
        </span>
        <strong>{title}</strong>
        <span className={`agent-status tone-${tone}`}>{label}</span>
      </button>
      {selected && <div ref={chatTarget} className="agent-canvas-chat"/>}
    </article>;
  }

  return <section className="agent-canvas panel" aria-label="Canvas do chat">
    <header className="agent-canvas-toolbar">
      <h1><Network size={17} aria-hidden="true"/> Canvas</h1>
      <button ref={closeButton} type="button" className="context-action" onClick={close}>
        <ArrowLeft size={15} aria-hidden="true"/> Voltar ao chat
      </button>
    </header>
    <div className="agent-canvas-viewport" tabIndex={0} role="region" aria-label="Sessões vinculadas">
      <div className="agent-canvas-graph">
        {group.root ? card(group.root) : group.id && <div className="agent-canvas-missing">{group.name}</div>}
        {!!group.children.length && <ul className={group.id ? 'agent-canvas-children linked' : 'agent-canvas-children'} aria-label="Subagentes">
          {group.children.map(child => <li key={child.id} className={child.id === currentId ? 'selected' : undefined}>{card(child)}</li>)}
        </ul>}
      </div>
    </div>
  </section>;
}
