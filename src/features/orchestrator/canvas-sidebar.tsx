import { SearchField } from '../../shared/ui/ui';
import { PagedList } from '../../shared/ui/paged-list';
import { ChevronRight, CircleAlert, CircleCheck, CircleDot, Clock3, Ellipsis, EyeOff, Folder, LayoutGrid, LocateFixed, PanelBottom, PauseCircle, PencilLine, Pin, TerminalSquare, Trash2, X } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps,
  type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent } from 'react';
import { createPortal } from 'react-dom';
import type { AgentCanvas } from './agent-canvas';
import { sessionTitle, type AgentSession } from './agents';
import { canvasId, canvasSidebarMenuPosition, shellCanvasId, type CanvasPoint } from './agent-canvas-model';
import { sections, sidebarTree } from './canvas-sidebar-model';
import { CanvasAreaSidebar, canvasSessionDrag } from './canvas-areas';

function preference(key: string, fallback: string) {
  try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; }
}
function save(key: string, value: string) {
  try { localStorage.setItem(key, value); } catch { /* Keep in-memory preferences when storage is unavailable. */ }
}

const icons = { running: CircleDot, error: CircleAlert, handoff: PauseCircle, history: Clock3, done: CircleCheck };
const widthKey = 'canvas-sidebar-width';
const clamp = (width: number) => Math.min(420, Math.max(168, width));
type Tree = ReturnType<typeof sidebarTree>['trees'][number];

export function CanvasSidebar({ project, projectPicker, context, contexts, sessions, groups, activity, hiddenIds,
  view, visible, selected, closing, navigate, selectView, selectContext, openHidden, rename, onDelete, hide, areaSidebar,
  pinnedShells = [], onFocusShell, onUnpinShell, onKillShell }:
  ComponentProps<typeof AgentCanvas> & { areaSidebar: Omit<ComponentProps<typeof CanvasAreaSidebar>, 'activity' | 'hidden' | 'query'> }) {
  const pinKey = 'canvas-pins:' + JSON.stringify([project, context]);
  const [pins, setPins] = useState<string[]>(() => {
    try {
      const items = JSON.parse(preference(pinKey, '[]'));
      return Array.isArray(items) ? items.filter(id => typeof id === 'string') : [];
    } catch { return []; }
  });
  const [width, setWidth] = useState(() => clamp(Number(preference(widthKey, '236')) || 236));
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const search = useRef<HTMLInputElement>(null);
  const pane = useRef<HTMLElement>(null);
  const { trees, count, terminals } = useMemo(() =>
    sidebarTree(sessions.filter(node => !hiddenIds.has(canvasId(node))), groups, activity, pins, query),
    [sessions, hiddenIds, groups, activity, pins, query]);
  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'k' || event.altKey || event.shiftKey ||
        document.querySelector('dialog[open]') || (event.target as HTMLElement)?.closest?.('.xterm, [contenteditable=true], textarea')) return;
      event.preventDefault();
      search.current?.focus();
      search.current?.select();
    }
    document.addEventListener('keydown', shortcut);
    return () => document.removeEventListener('keydown', shortcut);
  }, []);
  useEffect(() => { save(widthKey, String(width)); }, [width]);
  const pinFocus = useRef<string>();
  useLayoutEffect(() => {
    if (!pinFocus.current) return;
    const target = pane.current?.querySelector<HTMLElement>('[data-sidebar-session-id="' + CSS.escape(pinFocus.current) + '"]');
    pinFocus.current = undefined;
    target?.closest('details')?.setAttribute('open', '');
    target?.focus();
  }, [pins]);

  function togglePin(session: AgentSession) {
    const id = canvasId(session);
    const next = pins.includes(id) ? pins.filter(item => item !== id) : [...pins, id];
    save(pinKey, JSON.stringify(next));
    pinFocus.current = session.id;
    setPins(next);
    closeSidebarMenu();
  }
  const [sidebarMenu, setSidebarMenu] = useState<{ id: string; trigger: HTMLButtonElement; point: CanvasPoint }>();
  const sidebarMenuRef = useRef<HTMLDivElement>(null);
  const menuSession = sidebarMenu && sessions.find(session => session.id === sidebarMenu.id);
  useLayoutEffect(() => {
    const element = sidebarMenuRef.current;
    const owner = element?.ownerDocument.defaultView;
    if (!element || !owner || !sidebarMenu) return;
    const point = canvasSidebarMenuPosition(sidebarMenu.point, element.getBoundingClientRect(),
      { width: owner.innerWidth, height: owner.innerHeight });
    element.style.left = point.x + 'px';
    element.style.top = point.y + 'px';
    element.querySelector('button')?.focus({ preventScroll: true });
  }, [sidebarMenu, menuSession?.id]);

  useEffect(() => {
    if (!sidebarMenu) return;
    const host = sidebarMenu.trigger.ownerDocument;
    const sidebar = sidebarMenu.trigger.closest('.agent-canvas-sidebar');
    const close = () => setSidebarMenu(undefined);
    const dismissOutside = (event: MouseEvent) => {
      if (!sidebarMenuRef.current?.contains(event.target as Node)) close();
    };
    host.addEventListener('pointerdown', dismissOutside);
    sidebar?.addEventListener('scroll', close, true);
    host.defaultView?.addEventListener('resize', close);
    return () => {
      host.removeEventListener('pointerdown', dismissOutside);
      sidebar?.removeEventListener('scroll', close, true);
      host.defaultView?.removeEventListener('resize', close);
    };
  }, [sidebarMenu]);

  function sidebarActions(session?: AgentSession) {
    if (!session || closing.includes(session.id)) return {};
    const { id } = session;
    function open(trigger: HTMLButtonElement, point?: CanvasPoint) {
      const bounds = trigger.getBoundingClientRect();
      setSidebarMenu({ id, trigger, point: point ?? { x: bounds.left, y: bounds.bottom } });
    }
    return {
      'aria-haspopup': 'menu' as const,
      'aria-expanded': sidebarMenu?.id === id,
      onContextMenu: (event: ReactMouseEvent<HTMLButtonElement>) => {
        event.preventDefault();
        open(event.currentTarget, { x: event.clientX, y: event.clientY });
      },
      onKeyDown: (event: ReactKeyboardEvent<HTMLButtonElement>) => {
        if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
        event.preventDefault();
        open(event.currentTarget);
      },
    };
  }

  function closeSidebarMenu() {
    sidebarMenu?.trigger.focus({ preventScroll: true });
    setSidebarMenu(undefined);
  }


  function row(item: Tree['kids'][number], destination: string, tree?: Tree) {
    const { session, status, title, full, time, pinned } = item;
    const open = tree && (expanded[tree.id] ?? (view === destination || !!query.trim() || tree.kids.some(kid => kid.pinned)));
    const current = tree && !tree.terminal ? view === destination : view === destination && session.id === selected?.id;
    const Icon = icons[status.tone as keyof typeof icons] ?? Clock3;
    const tooltip = [full, session.name, session.driver, status.label,
      time && (activity[session.id]?.changedAt || session.endedAt ? 'Última atividade ' : 'Início ') + new Date(time).toLocaleString('pt-BR')].filter(Boolean).join('\n');
    return <div className="canvas-branch" key={session.id}>
      <div className="canvas-entry" data-current={current || undefined}>
        {tree && tree.kids.length > 0 && <button className="canvas-toggle" aria-expanded={open}
          aria-label={(open ? 'Recolher ' : 'Expandir ') + title}
          onClick={() => setExpanded(previous => ({ ...previous, [tree.id]: !open }))}><ChevronRight size={14}/></button>}
        <button className="agent-canvas-folder" data-sidebar-session-id={session.id} aria-current={current || undefined}
          aria-label={title + ' · ' + status.label} title={tooltip} {...sidebarActions(session)}
          draggable onDragStart={event => {
            event.dataTransfer.setData(canvasSessionDrag, canvasId(session));
            event.dataTransfer.effectAllowed = 'move';
          }}
          onClick={() => {
            if (tree) setExpanded(previous => ({ ...previous, [tree.id]: true }));
            navigate(session, destination);
          }}>
          <Icon size={14} data-state={status.tone}/>
          {tree?.terminal && <TerminalSquare size={13}/>}
          {pinned && <Pin size={12}/>}
          <span>{title}</span>
          {!!tree?.kids.length && <i data-count={tree.kids.length} data-state={tree.urgent}
            title={tree.kids.length + ' subagente(s)'}/>}
        </button>
        <button className="canvas-more" disabled={closing.includes(session.id)} aria-label={'Ações de ' + title}
          aria-haspopup="menu" aria-expanded={sidebarMenu?.id === session.id}
          onClick={event => {
            const trigger = event.currentTarget;
            const bounds = trigger.getBoundingClientRect();
            setSidebarMenu({ id: session.id, trigger, point: { x: bounds.left, y: bounds.bottom } });
          }}><Ellipsis size={15}/></button>
      </div>
      {open && tree.kids.length > 0 && <div className="agent-canvas-folder-sessions">
        {tree.kids.map(child => row(child, destination))}
      </div>}
    </div>;
  }

  return <>
    <aside ref={pane} className="agent-canvas-sidebar" aria-label="Projetos e sessões" style={{ flexBasis: width }}>
      {projectPicker}
      <SearchField className="canvas-search" ref={search} label="Buscar sessões" placeholder="Buscar sessões" value={query}
        shortcut={navigator.platform.includes('Mac') ? 'Meta+K' : 'Control+K'}
        onChange={value => { setQuery(value); setExpanded({}); }}
        onKeyDown={event => { if (event.key === 'Escape' && query) { event.stopPropagation(); setQuery(''); } }}/>
      <div className="canvas-scroll">
        {contexts.map(item => <details key={item.id} open={item.id === context || undefined}>
          <summary onClick={() => { if (item.id !== context) selectContext(item.id); }}><Folder size={15}/> {item.name}</summary>
          {item.id === context && <div className="agent-canvas-folders">
            <button className="canvas-nav" aria-current={view === 'all' || undefined} onClick={() => selectView('all')}>
              <LayoutGrid size={14}/><span>Todas as instâncias</span><i data-count={count}/></button>
            <button className="canvas-nav" aria-current={view === 'terminals' || undefined} onClick={() => selectView('terminals')}>
              <TerminalSquare size={14}/><span>Terminais independentes</span><i data-count={terminals}/></button>
            <CanvasAreaSidebar {...areaSidebar} activity={activity} hidden={hiddenIds} query={query}/>
            {!trees.length && <div className="canvas-search-empty"><p role="status">{query ? 'Nenhuma sessão encontrada' : 'Nenhuma sessão visível'}</p>
              {query && <button type="button" className="context-action" onClick={() => { setQuery(''); search.current?.focus(); }}>Limpar filtros</button>}
            </div>}
            {sections.map((label, index) => {
              const entries = trees.filter(tree => tree.section === index);
              return entries.length > 0 && <details className="canvas-section" key={label + Boolean(query)}
                open={index !== 5 || !!query || entries.some(tree => tree.id === view)}>
                <summary>{label}<i data-count={entries.length}/></summary>
                <PagedList items={entries} pageSize={60} resetKey={query} label="sessões" render={tree => tree.root ? row(tree.root, tree.terminal ? 'terminals' : tree.id, tree) :
                  <details key={tree.id} open><summary>Orquestrador indisponível</summary>
                    <div className="agent-canvas-folder-sessions">{tree.kids.map(child => row(child, tree.id))}</div>
                  </details>}/>
              </details>;
            })}
            {(() => {
              const searchText = query.trim().toLocaleLowerCase();
              const filteredShells = searchText
                ? pinnedShells.filter(shell => shell.title.toLocaleLowerCase().includes(searchText) || shell.cwd.toLocaleLowerCase().includes(searchText))
                : pinnedShells;
              if (!filteredShells.length) return null;
              return <details className="canvas-section" open>
                <summary>Terminais<i data-count={filteredShells.length}/></summary>
                {filteredShells.map(shell => {
                  const nodeId = shellCanvasId(shell.id);
                  const Icon = shell.exited ? Clock3 : CircleDot;
                  return <div className="canvas-shell-item" key={shell.id}>
                    <button
                      type="button"
                      className="agent-canvas-folder"
                      title={`${shell.title}\n${shell.cwd}`}
                      draggable
                      onDragStart={event => {
                        event.dataTransfer.setData(canvasSessionDrag, nodeId);
                        event.dataTransfer.effectAllowed = 'move';
                      }}
                      onClick={() => onFocusShell?.(shell.id)}
                    >
                      <Icon size={13} aria-hidden="true" />
                      <span>{shell.title}</span>
                    </button>
                    <div className="canvas-shell-item-actions">
                      {onUnpinShell && (
                        <button type="button" title="Voltar ao dock" aria-label={`Voltar ${shell.title} ao dock`} onClick={() => onUnpinShell(shell.id)}>
                          <PanelBottom size={13} aria-hidden="true" />
                        </button>
                      )}
                      {onKillShell && (
                        <button type="button" title="Encerrar terminal" aria-label={`Encerrar ${shell.title}`} onClick={() => onKillShell(shell.id)}>
                          <X size={13} aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  </div>;
                })}
              </details>;
            })()}
          </div>}
        </details>)}
      </div>
      <button className="canvas-nav canvas-hidden" disabled={!hiddenIds.size} onClick={openHidden}>
        <EyeOff size={14}/><span>Ocultos</span><i data-count={hiddenIds.size}/></button>
    </aside>
    <div role="separator" className="canvas-resizer" tabIndex={0} aria-label="Largura da barra de sessões"
      aria-orientation="vertical" aria-valuemin={168} aria-valuemax={420} aria-valuenow={width}
      onPointerDown={event => event.currentTarget.setPointerCapture(event.pointerId)}
      onPointerMove={event => {
        if (event.currentTarget.hasPointerCapture(event.pointerId) && pane.current)
          setWidth(clamp(Math.round(event.clientX - pane.current.getBoundingClientRect().left)));
      }}
      onDoubleClick={() => setWidth(236)}
      onKeyDown={event => {
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          event.preventDefault();
          setWidth(clamp(width + (event.key === 'ArrowLeft' ? -12 : 12)));
        }
      }}/>
    {sidebarMenu && menuSession && createPortal(
      <div className="agent-canvas-sidebar-menu" role="menu" aria-label={sessionTitle(menuSession)} ref={sidebarMenuRef}
        onKeyDown={event => {
          if (event.key === 'Escape' || event.key === 'Tab') {
            event.preventDefault();
            closeSidebarMenu();
          } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled')];
            const index = items.indexOf(event.target as HTMLButtonElement);
            const step = event.key === 'ArrowDown' ? 1 : -1;
            items[(index + step + items.length) % items.length]?.focus({ preventScroll: true });
          }
        }}>
        <button type="button" role="menuitem" className="context-action" disabled={closing.includes(menuSession.id)}
          onClick={() => {
            closeSidebarMenu();
            rename(menuSession, sidebarMenu.trigger.ownerDocument);
          }}><PencilLine size={13} aria-hidden="true"/> Renomear sessão</button>
        <button type="button" role="menuitem" className="context-action agent-canvas-delete" disabled={closing.includes(menuSession.id)}
          onClick={event => {
            closeSidebarMenu();
            onDelete(menuSession, event.currentTarget.ownerDocument);
          }}><Trash2 size={13} aria-hidden="true"/> Excluir sessão</button>
        <button type="button" role="menuitem" className="context-action" onClick={() => togglePin(menuSession)}>
          <Pin size={13}/> {pins.includes(canvasId(menuSession)) ? 'Desafixar sessão' : 'Fixar sessão'}</button>
        <button type="button" role="menuitem" className="context-action" disabled={closing.includes(menuSession.id)}
          onClick={() => { closeSidebarMenu(); hide(menuSession); }}><EyeOff size={13}/> Ocultar nó</button>
        <button type="button" role="menuitem" className="context-action" onClick={() => {
          const node = visible.find(session => canvasId(session) === canvasId(menuSession));
          closeSidebarMenu();
          navigate(node ?? menuSession, node ? view : 'all');
        }}><LocateFixed size={13} aria-hidden="true"/> Focar sessão</button>
      </div>, sidebarMenu.trigger.ownerDocument.body)}

  </>;
}
