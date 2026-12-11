import { Maximize, Network } from 'lucide-react';
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { EmptyState } from '../../shared/ui/ui';
import { SessionProviderIcon, sessionTitle, type AgentSession, type SessionGroup } from './agents';
import { canvasGroups, canvasStatus } from './agent-canvas-model';
import type { SessionActivity } from './orchestrator';
import './agent-canvas.css';

export function AgentCanvas({ groups, currentId, closing, activity, select }: {
  groups: SessionGroup[];
  currentId?: string;
  closing: string[];
  activity: Record<string, SessionActivity>;
  select(id: string, card: HTMLButtonElement): void;
}) {
  const [showAll, setShowAll] = useState(false);
  const [fit, setFit] = useState(false);
  const [scale, setScale] = useState(1);
  const viewport = useRef<HTMLDivElement>(null);
  const graph = useRef<HTMLUListElement>(null);
  const visible = useMemo(() => canvasGroups(groups, showAll), [groups, showAll]);
  const hasSessions = visible.length > 0;

  useLayoutEffect(() => {
    const area = viewport.current;
    const map = graph.current;
    if (!fit || !area || !map) return;

    const resize = () => {
      if (area.clientWidth && map.offsetWidth) {
        setScale(Math.max(0.75, Math.min(1, area.clientWidth / map.offsetWidth)));
      }
    };
    resize();
    area.scrollTo(0, 0);
    const observer = new ResizeObserver(resize);
    observer.observe(area);
    observer.observe(map);
    return () => observer.disconnect();
  }, [fit, hasSessions]);

  function card(session: AgentSession) {
    const title = sessionTitle(session);
    const { tone, label } = canvasStatus(session, activity[session.id]);
    return <button type="button" className="agent-canvas-card" aria-pressed={currentId === session.id}
      disabled={closing.includes(session.id)} onClick={event => select(session.id, event.currentTarget)}>
      <strong title={title}>{title}</strong>
      <span className="agent-canvas-card-meta">
        <SessionProviderIcon session={session}/>
        <span>{session.name}</span>
      </span>
      <span className={`agent-status tone-${tone}`}>{label}</span>
    </button>;
  }

  return <section className="agent-canvas panel" aria-label="Canvas de sessões">
    <div className="agent-canvas-toolbar">
      <div className="ui-selector" role="group" aria-label="Filtrar Canvas">
        <button type="button" aria-pressed={!showAll} onClick={() => setShowAll(false)}>Em andamento</button>
        <button type="button" aria-pressed={showAll} onClick={() => setShowAll(true)}>Todas</button>
      </div>
      <button type="button" className="context-action" aria-pressed={fit} disabled={!visible.length}
        onClick={() => setFit(value => !value)}><Maximize size={15} aria-hidden="true"/> Enquadrar</button>
    </div>
    {!visible.length ? <EmptyState title={showAll ? 'Nenhuma sessão neste contexto' : 'Nenhuma sessão em andamento'}>
      {showAll ? 'Abra uma sessão na visualização em árvore.' : 'Use Todas para consultar sessões anteriores.'}
    </EmptyState> : <div ref={viewport} className="agent-canvas-viewport" tabIndex={0} role="region" aria-label="Mapa de sessões">
      <ul ref={graph} className="agent-canvas-graph" style={{ zoom: fit ? scale : 1 }}>
        {visible.map(({ id, name, root, children }) => <li key={id} className="agent-canvas-branch" aria-label={root ? sessionTitle(root) : name}>
          <div className="agent-canvas-root">
            <span className="agent-canvas-role">{id ? 'Orquestrador' : 'Sem vínculo'}</span>
            {root ? card(root) : <div className="agent-canvas-missing"><Network size={15} aria-hidden="true"/> {name}</div>}
          </div>
          {children.length > 0 && <ul className="agent-canvas-children" aria-label="Subagentes">
            {children.map(child => <li key={child.id}>{card(child)}</li>)}
          </ul>}
        </li>)}
      </ul>
    </div>}
  </section>;
}
