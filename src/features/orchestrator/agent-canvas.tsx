import { Folder, Maximize, Minus, Network, Plus, X } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { ArchivedOutput, isSessionRunning, SessionProviderIcon, sessionTitle, type AgentSession, type SessionGroup } from './agents';
import {
  canvasFolders, canvasId, canvasStatus, placeCanvasNode, readCanvasLayout, writeCanvasLayout, zoomCanvas,
  type CanvasLaunchKind, type CanvasPoint, type CanvasRect,
} from './agent-canvas-model';
import type { SessionActivity } from './orchestrator';
import './agent-canvas.css';

type Drag = { start: CanvasPoint; original: CanvasPoint; id?: string; size?: CanvasRect };

export function AgentCanvas({
  project, projectPicker, contexts, context, loading, groups, sessions, visible, hiddenCount, view, selected, chat,
  activity, closing, revision, pending, selectContext, selectView, select, openChat, closeChat, chatTarget, terminalTarget,
  launch, openHidden, hide, stop,
}: {
  project: string;
  projectPicker: ReactNode;
  contexts: { id: string; name: string }[];
  context: string;
  loading: boolean;
  groups: SessionGroup[];
  sessions: AgentSession[];
  visible: AgentSession[];
  hiddenCount: number;
  view: string;
  selected?: AgentSession;
  chat: boolean;
  activity: Record<string, SessionActivity>;
  closing: string[];
  revision: number;
  pending?: { point?: CanvasPoint; starting: boolean };
  selectContext(id: string): void;
  selectView(id: string): void;
  select(id: string): void;
  openChat(id: string): void;
  closeChat(): void;
  chatTarget(node: HTMLDivElement | null): void;
  terminalTarget(id: string, node: HTMLDivElement | null): void;
  launch(kind: CanvasLaunchKind, point?: CanvasPoint): void;
  openHidden(): void;
  hide(session: AgentSession): void;
  stop(session: AgentSession): void;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag>();
  const conversationTrigger = useRef<HTMLButtonElement>();
  const conversationPanel = useRef<HTMLElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const conversationDrag = useRef<{ x: number; width: number }>();
  const [panelWidth, setPanelWidth] = useState(420);
  const [saveFailed, setSaveFailed] = useState(false);
  const [menu, setMenu] = useState<{ local: CanvasPoint; world?: CanvasPoint }>();
  const [layout, setLayout] = useState(() => readCanvasLayout(project, context, view));
  const { camera } = layout;

  useLayoutEffect(() => {
    setLayout(previous => visible.reduce((next, session) => placeCanvasNode(next, canvasId(session)), previous));
  }, [visible]);

  useLayoutEffect(() => {
    setLayout(visible.reduce((next, session) => placeCanvasNode(next, canvasId(session)), readCanvasLayout(project, context, view)));
    // Only external placements change revision; visible changes are handled separately.
  }, [revision]);

  useLayoutEffect(() => {
    if (!loading) setSaveFailed(!writeCanvasLayout(project, context, view, layout));
  }, [project, context, view, loading, layout]);

  useEffect(() => {
    if (chat) closeButton.current?.focus({ preventScroll: true });
  }, [chat]);

  useEffect(() => {
    const panel = conversationPanel.current;
    if (!panel) return;
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.stopPropagation();
      dismissConversation();
    };
    panel.addEventListener('keydown', handleEscape);
    return () => panel.removeEventListener('keydown', handleEscape);
  }, [chat, closeChat]);

  function updateZoom(point: CanvasPoint, zoom: number) {
    setLayout(previous => ({ ...previous, camera: zoomCanvas(previous.camera, point, zoom) }));
  }

  function fit() {
    const element = viewport.current;
    const nodes = visible.flatMap(session => layout.nodes[canvasId(session)] ?? []);
    if (!element || !nodes.length) return;
    const left = Math.min(...nodes.map(node => node.x));
    const top = Math.min(...nodes.map(node => node.y));
    const right = Math.max(...nodes.map(node => node.x + node.width));
    const bottom = Math.max(...nodes.map(node => node.y + node.height));
    const zoom = Math.max(0.15, Math.min(1, (element.clientWidth - 48) / (right - left), (element.clientHeight - 48) / (bottom - top)));
    setLayout(previous => ({ ...previous, camera: { x: 24 - left * zoom, y: 24 - top * zoom, zoom } }));
  }

  function begin(event: PointerEvent<HTMLElement>, original: CanvasPoint, id?: string, size?: CanvasRect) {
    if (event.button !== 0 && event.button !== 1) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { start: { x: event.clientX, y: event.clientY }, original, id, size };
    setMenu(undefined);
  }

  function move(event: PointerEvent<HTMLElement>) {
    const gesture = drag.current;
    if (!gesture) return;
    const dx = event.clientX - gesture.start.x;
    const dy = event.clientY - gesture.start.y;
    const { id, original, size } = gesture;
    setLayout(previous => {
      if (!id) return { ...previous, camera: { ...previous.camera, x: original.x + dx, y: original.y + dy } };
      const node = previous.nodes[id];
      const rect = size
        ? { ...node, width: Math.max(280, size.width + dx / previous.camera.zoom), height: Math.max(180, size.height + dy / previous.camera.zoom) }
        : { ...node, x: original.x + dx / previous.camera.zoom, y: original.y + dy / previous.camera.zoom };
      return { ...previous, nodes: { ...previous.nodes, [id]: rect } };
    });
  }

  function menuAt(local: CanvasPoint, place: boolean) {
    setMenu({ local, world: place ? { x: (local.x - camera.x) / camera.zoom, y: (local.y - camera.y) / camera.zoom } : undefined });
  }

  function dismissConversation() {
    closeChat();
    const target = conversationTrigger.current?.isConnected ? conversationTrigger.current : viewport.current;
    target?.focus({ preventScroll: true });
  }

  const folder = canvasFolders(groups).find(group => group.id === view);
  const canDelegate = view === 'all' ? groups.some(group => group.root && group.root.canvasRole !== 'terminal'
    && isSessionRunning(group.root) && !closing.includes(group.root.id))
    : Boolean(folder?.root && isSessionRunning(folder.root) && !closing.includes(folder.root.id));

  return <section className="agent-canvas panel" aria-label="Canvas">
    <aside className="agent-canvas-sidebar" aria-label="Projetos e sessões">
      {projectPicker}
      {contexts.map(item => <details key={item.id} open={item.id === context || undefined}>
        <summary onClick={() => { if (item.id !== context) selectContext(item.id); }}><Folder size={15}/> {item.name}</summary>
        {item.id === context && <div className="agent-canvas-folders">
          <button aria-current={view === 'all' ? 'true' : undefined} onClick={() => selectView('all')}>Todas as instâncias</button>
          <button aria-current={view === 'terminals' ? 'true' : undefined} onClick={() => selectView('terminals')}>Terminais independentes</button>
          {canvasFolders(groups).map(group => <button key={group.id} title={group.root ? sessionTitle(group.root) : group.name}
            aria-current={view === group.id ? 'true' : undefined} onClick={() => selectView(group.id)}>
            <Folder size={14}/> {group.root ? sessionTitle(group.root) : 'Orquestrador indisponível'}
          </button>)}
          <button disabled={!hiddenCount} onClick={openHidden}>Ocultos ({hiddenCount})</button>
        </div>}
      </details>)}
    </aside>
    <div className="agent-canvas-main">
      <header className="agent-canvas-toolbar">
        <h1><Network size={17} aria-hidden="true"/> Canvas</h1>
        <div className="agent-canvas-tools">
          <button className="primary ui-compact" disabled={loading || pending?.starting}
            onClick={() => pending ? launch('terminal') : menu ? setMenu(undefined) : menuAt({ x: 32, y: 28 }, false)}>
            <Plus size={15}/> {pending && !pending.starting ? 'Consultar lançamento' : 'Novo'}
          </button>
          <button className="context-action" aria-label="Diminuir zoom" onClick={() => updateZoom({ x: 0, y: 0 }, camera.zoom / 1.2)}><Minus size={15}/></button>
          <span aria-label="Zoom">{Math.round(camera.zoom * 100)}%</span>
          <button className="context-action" aria-label="Aumentar zoom" onClick={() => updateZoom({ x: 0, y: 0 }, camera.zoom * 1.2)}><Plus size={15}/></button>
          <button className="context-action" aria-label="Enquadrar todos" onClick={fit}><Maximize size={15}/></button>
        </div>
      </header>
      {saveFailed && <div role="alert" className="notice">Não foi possível salvar o layout do Canvas.</div>}
      <div ref={viewport} className="agent-canvas-viewport" tabIndex={0} role="region" aria-label="Quadro de sessões"
        onPointerDown={event => {
          if (event.target === event.currentTarget) {
            event.currentTarget.focus({ preventScroll: true });
            begin(event, camera);
          }
        }}
        onPointerMove={move} onLostPointerCapture={() => { drag.current = undefined; }}
        onContextMenu={event => {
          if (event.target !== event.currentTarget) return;
          event.preventDefault();
          if (pending || loading) return;
          const bounds = event.currentTarget.getBoundingClientRect();
          menuAt({ x: event.clientX - bounds.left, y: event.clientY - bounds.top }, true);
        }}
        onWheel={event => {
          if (event.target !== event.currentTarget) return;
          const bounds = event.currentTarget.getBoundingClientRect();
          if (event.ctrlKey || event.altKey) {
            updateZoom({ x: event.clientX - bounds.left, y: event.clientY - bounds.top }, camera.zoom * Math.exp(-event.deltaY / 400));
          } else {
            setLayout(previous => ({ ...previous, camera: { ...previous.camera, x: previous.camera.x - event.deltaX, y: previous.camera.y - event.deltaY } }));
          }
        }}
        onKeyDown={event => {
          if (event.target !== event.currentTarget) return;
          if (event.key === 'Escape') setMenu(undefined);
          if (event.key === '+' || event.key === '-') updateZoom({ x: 0, y: 0 }, camera.zoom * (event.key === '+' ? 1.2 : 1 / 1.2));
          if (event.key === '0') fit();
          if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) {
            event.preventDefault();
            const dx = event.key === 'ArrowLeft' ? 56 : event.key === 'ArrowRight' ? -56 : 0;
            const dy = event.key === 'ArrowUp' ? 56 : event.key === 'ArrowDown' ? -56 : 0;
            setLayout(previous => ({ ...previous, camera: { ...previous.camera, x: previous.camera.x + dx, y: previous.camera.y + dy } }));
          }
        }}>
        {!visible.length && !pending && <p className="agent-canvas-empty">{loading ? 'Carregando sessões…' : 'Use + Novo para iniciar uma sessão.'}</p>}
        <div className="agent-canvas-world" style={{ transform: `translate(${camera.x}px, ${camera.y}px) scale(${camera.zoom})` }}>
          {visible.map(session => {
            const id = canvasId(session);
            const rect = layout.nodes[id];
            if (!rect) return null;
            const { tone, label } = canvasStatus(session, activity[session.id]);
            const active = selected?.id === session.id;
            const title = sessionTitle(session);
            const canChat = session.integrated || session.mode === 'background-subagent';
            const previous = sessions.filter(entry => canvasId(entry) === id && entry.id !== session.id);
            return <article key={id} className="agent-canvas-card" style={{ left: rect.x, top: rect.y, width: rect.width, height: rect.height }}
              data-session-id={session.id} data-logical-id={id} data-selected={active || undefined} aria-label={title}>
              <button type="button" className="agent-canvas-card-select" onClick={() => select(session.id)}
                onPointerDown={event => begin(event, rect, id)}>
                <SessionProviderIcon session={session}/><strong title={title}>{title}</strong>
                <span className={`agent-status tone-${tone}`}>{label}</span>
              </button>
              <div className="agent-canvas-card-actions">
                {!session.archived && <button type="button" className="context-action" title="F6 volta ao cabeçalho" onClick={event => {
                  select(session.id);
                  const terminal = event.currentTarget.closest('article')?.querySelector<HTMLElement>('.xterm-helper-textarea');
                  terminal?.focus({ preventScroll: true });
                }}>{session.integrated || session.mode === 'background-subagent' ? 'Focar saída' : 'Focar terminal'}</button>}
                <button type="button" className="context-action" onClick={event => {
                  conversationTrigger.current = event.currentTarget;
                  openChat(session.id);
                }}>{canChat ? 'Conversa' : 'Detalhes'}</button>
                <button type="button" className="context-action" disabled={closing.includes(session.id)} onClick={() => hide(session)}>Ocultar nó</button>
                {isSessionRunning(session) && !session.archived && <button type="button" className="context-action"
                  disabled={closing.includes(session.id)} onClick={() => stop(session)}>Encerrar sessão</button>}
              </div>
              <div className="agent-canvas-output">
                {session.archived ? <ArchivedOutput key={session.id} session={session}/>
                  : <CanvasTerminalSlot id={session.id} mount={terminalTarget}/>}
              </div>
              {!!previous.length && <details className="agent-canvas-previous"><summary>Execuções anteriores ({previous.length})</summary>
                {previous.map(item => <button key={item.id} className="context-action" onClick={event => {
                  conversationTrigger.current = event.currentTarget;
                  openChat(item.id);
                }}>{item.startedAt ? new Date(item.startedAt).toLocaleString() : item.id.slice(0, 8)}</button>)}
              </details>}
              <button type="button" className="agent-canvas-resize" aria-label={`Redimensionar ${title}`}
                onPointerDown={event => begin(event, rect, id, rect)}
                onKeyDown={event => {
                  if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
                  event.preventDefault();
                  const width = Math.max(280, rect.width + (event.key === 'ArrowLeft' ? -24 : event.key === 'ArrowRight' ? 24 : 0));
                  const height = Math.max(180, rect.height + (event.key === 'ArrowUp' ? -24 : event.key === 'ArrowDown' ? 24 : 0));
                  setLayout(previous => ({ ...previous, nodes: { ...previous.nodes, [id]: { ...rect, width, height } } }));
                }}/>
            </article>;
          })}
          {pending && <div className="agent-canvas-marker" role="status" style={{ left: pending.point?.x ?? 0, top: pending.point?.y ?? 0 }}>
            {pending.starting ? 'Iniciando…' : 'Confirmação pendente'}
          </div>}
        </div>
        {menu && <div className="agent-canvas-menu panel" aria-label="Nova sessão"
          style={{ left: Math.max(0, Math.min(menu.local.x, (viewport.current?.clientWidth ?? 280) - 220)), top: Math.max(0, Math.min(menu.local.y, (viewport.current?.clientHeight ?? 180) - 160)) }}
          onKeyDown={event => { if (event.key === 'Escape') { setMenu(undefined); viewport.current?.focus(); } }}>
          {([['terminal', 'Terminal'], ['orchestrator', 'Orquestrador'], ['subagent', 'Subagente']] as const).map(([kind, title]) =>
            <button key={kind} type="button" className="context-action" disabled={kind === 'subagent' && !canDelegate}
              onClick={() => { launch(kind, menu.world); setMenu(undefined); }}>{title}</button>)}
          {!canDelegate && <small>Subagente exige um orquestrador ativo.</small>}
        </div>}
      </div>
    </div>
    {chat && selected && <aside ref={conversationPanel} className="agent-canvas-conversation" aria-label="Conversa e detalhes"
      style={{ '--canvas-chat-width': panelWidth + 'px' } as React.CSSProperties}>
      <div className="agent-canvas-conversation-resize" role="separator" aria-label="Largura da conversa" aria-orientation="vertical" tabIndex={0}
        aria-valuemin={280} aria-valuemax={720} aria-valuenow={panelWidth}
        onPointerDown={event => {
          conversationDrag.current = { x: event.clientX, width: panelWidth };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={event => {
          const gesture = conversationDrag.current;
          if (gesture) setPanelWidth(Math.max(280, Math.min(720, gesture.width + gesture.x - event.clientX)));
        }}
        onLostPointerCapture={() => { conversationDrag.current = undefined; }}
        onKeyDown={event => {
          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
          event.preventDefault();
          setPanelWidth(Math.max(280, Math.min(720, panelWidth + (event.key === 'ArrowLeft' ? 24 : -24))));
        }}/>
      <header><strong>{sessionTitle(selected)}</strong>
        <button ref={closeButton} type="button" className="context-action" aria-label="Fechar conversa" onClick={dismissConversation}><X size={16}/></button>
      </header>
      <div ref={chatTarget} className="agent-canvas-chat"/>
    </aside>}
  </section>;
}

function CanvasTerminalSlot({ id, mount }: { id: string; mount(id: string, node: HTMLDivElement | null): void }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    mount(id, ref.current);
    return () => mount(id, null);
  }, [id, mount]);
  return <div className="agent-canvas-terminal" ref={ref}/>;
}
