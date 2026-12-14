import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { AppWindow, ChevronDown, ChevronUp, Maximize2, Minimize2, PanelBottom } from 'lucide-react';
import './terminal-layout.css';

const MIN_HEIGHT = 240;
const EMPTY_HEIGHT = 132;
const WORKSPACE_MIN_HEIGHT = 160;
const settingsKey = 'arsenal-terminal-layout';

function loadHeight(): number | undefined {
  try {
    const settings = JSON.parse(localStorage.getItem(settingsKey) || '{}');
    if (typeof settings?.height === 'number' && Number.isFinite(settings.height)) return Math.max(EMPTY_HEIGHT, settings.height);
  } catch { /* Optional preference. */ }
  return undefined;
}

export function TerminalLayout({
  children,
  onError,
  collapsed: controlledCollapsed,
  onCollapsedChange,
  embedded = false,
  toolbarAction,
  compactWhenEmpty = false,
}: {
  children(host: Document): ReactNode;
  onError(message: string): void;
  collapsed?: boolean;
  onCollapsedChange?(collapsed: boolean): void;
  embedded?: boolean;
  toolbarAction?: ReactNode;
  compactWhenEmpty?: boolean;
}) {
  const [height, setHeight] = useState(loadHeight);
  const [popup, setPopup] = useState<Window | null>(null);
  const [uncontrolledCollapsed, setUncontrolledCollapsed] = useState(false);
  const collapsed = !embedded && (controlledCollapsed ?? uncontrolledCollapsed);
  const setCollapsed = (next: boolean | ((value: boolean) => boolean)) => {
    const value = typeof next === 'function' ? next(collapsed) : next;
    if (onCollapsedChange) onCollapsedChange(value);
    else setUncontrolledCollapsed(value);
  };
  const [maximized, setMaximized] = useState(false);
  const [minHeight, setMinHeight] = useState(MIN_HEIGHT);
  const [limit, setLimit] = useState(() => Math.max(MIN_HEIGHT, window.innerHeight - WORKSPACE_MIN_HEIGHT - 80));
  const [host] = useState(() => document.createElement('div'));
  const mount = useRef<HTMLDivElement>(null);
  const popupRef = useRef<Window | null>(null);
  const drag = useRef<{ y: number; height: number; current: number } | null>(null);
  const emptyDock = compactWhenEmpty && !popup && !embedded;
  const compact = emptyDock && !maximized && (height ?? EMPTY_HEIGHT) < MIN_HEIGHT;
  const effectiveMinimum = emptyDock ? Math.min(EMPTY_HEIGHT, minHeight) : minHeight;
  const actualHeight = maximized ? limit : Math.min(Math.max(height ?? (emptyDock ? EMPTY_HEIGHT : 340), effectiveMinimum), limit);

  useLayoutEffect(() => {
    host.className = 'terminal-host' + (popup ? ' detached' : '');
  }, [host, popup]);

  useLayoutEffect(() => {
    mount.current?.appendChild(host);
    return () => host.remove();
  }, [host]);

  useEffect(() => {
    if (height === undefined) return;
    try { localStorage.setItem(settingsKey, JSON.stringify({ height })); } catch { /* Optional preference. */ }
  }, [height]);

  useLayoutEffect(() => {
    const workspace = mount.current?.parentElement;
    if (!workspace) return;
    const resize = () => {
      const available = workspace.clientHeight;
      if (!available) return;
      const nextMin = available < MIN_HEIGHT + WORKSPACE_MIN_HEIGHT
        ? Math.min(MIN_HEIGHT, Math.max(120, Math.floor(available * 0.6)))
        : MIN_HEIGHT;
      setMinHeight(nextMin);
      setLimit(Math.max(nextMin, available - WORKSPACE_MIN_HEIGHT));
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(workspace);
    return () => observer.disconnect();
  }, []);

  function reattach(close = true) {
    const child = popupRef.current;
    if (!child) return;
    popupRef.current = null;
    mount.current?.appendChild(host);
    setPopup(null);
    if (close && !child.closed) child.close();
  }

  useLayoutEffect(() => {
    if (embedded) reattach();
  }, [embedded]);

  useEffect(() => window.arsenal.onEvent(event => {
    if (event.type === 'terminal-window-closed' && popupRef.current?.closed) reattach(false);
  }), [host]);

  function detach() {
    if (popupRef.current && !popupRef.current.closed) {
      popupRef.current.focus();
      return;
    }
    const child = window.open('about:blank', 'arsenal-terminal', 'popup,width=960,height=640');
    if (!child) { onError('Não foi possível abrir a janela do terminal.'); return; }
    try {
      const childDocument = child.document;
      childDocument.title = 'Terminal — Agent Arsenal';
      childDocument.documentElement.lang = 'pt-BR';
      childDocument.body.classList.add('terminal-popup');
      for (const element of document.querySelectorAll('link[rel="stylesheet"], style')) {
        const copy = element.cloneNode(true);
        if (element instanceof HTMLLinkElement) (copy as HTMLLinkElement).href = element.href;
        childDocument.head.appendChild(copy);
      }
      popupRef.current = child;
      child.addEventListener('beforeunload', () => reattach(false), { once: true });
      childDocument.body.appendChild(host);
      setCollapsed(false);
      setPopup(child);
      child.focus();
    } catch (error) {
      child.close();
      onError(error instanceof Error ? error.message : String(error));
    }
  }

  function clampHeight(next: number) {
    return Math.min(Math.max(next, effectiveMinimum), limit);
  }

  function resizeTo(next: number) {
    setMaximized(false);
    setHeight(clampHeight(next));
  }

  function finishDrag() {
    if (!drag.current) return;
    const next = drag.current.current;
    drag.current = null;
    setMaximized(false);
    setHeight(next);
  }

  return <>
    <div ref={mount}
      hidden={embedded}
      className={'terminal-mount' + (popup ? ' terminal-placeholder' : '') + (collapsed ? ' collapsed' : '')}
      style={{ '--terminal-height': actualHeight + 'px' } as React.CSSProperties}>
      {popup && <>
        <button type="button" className="context-action" onClick={() => popup.focus()}><AppWindow size={15}/> Mostrar janela do terminal</button>
        <button type="button" className="context-action" onClick={() => reattach()}><PanelBottom size={15}/> Encaixar embaixo</button>
      </>}
    </div>
    {createPortal(<section className={'terminal-dock' + (collapsed && !popup ? ' collapsed' : '') + (compact ? ' terminal-dock--compact' : '')}
      aria-label={embedded ? 'Conversa da sessão' : 'Terminal'}>
      {!embedded && !popup && !collapsed && <div className="terminal-resize" tabIndex={0} role="separator" aria-orientation="horizontal"
        aria-label="Altura do terminal" aria-valuemin={effectiveMinimum} aria-valuemax={limit} aria-valuenow={actualHeight}
        onPointerDown={event => {
          if (event.button !== 0) return;
          event.preventDefault();
          drag.current = { y: event.clientY, height: actualHeight, current: actualHeight };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={event => {
          if (!drag.current) return;
          const next = clampHeight(drag.current.height + drag.current.y - event.clientY);
          drag.current.current = next;
          mount.current?.style.setProperty('--terminal-height', next + 'px');
        }}
        onPointerUp={finishDrag}
        onLostPointerCapture={finishDrag}
        onKeyDown={event => {
          if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
          event.preventDefault();
          resizeTo(event.key === 'Home' ? effectiveMinimum : event.key === 'End' ? limit : actualHeight + (event.key === 'ArrowUp' ? 24 : -24));
        }} />}
      {!embedded && <div className="terminal-toolbar">
        <strong>Terminal</strong>
        {toolbarAction}
        <div className="terminal-placement">
          {popup && <button type="button" title="Encaixar embaixo" aria-label="Encaixar embaixo" onClick={() => reattach()}><PanelBottom size={16}/></button>}
          {!popup && <button type="button" title="Abrir em janela separada" aria-label="Abrir em janela separada" onClick={detach}><AppWindow size={16}/></button>}
          {!popup && !collapsed && <button type="button" title={maximized ? 'Restaurar altura' : 'Maximizar altura'} aria-label={maximized ? 'Restaurar altura' : 'Maximizar altura'} onClick={() => setMaximized(value => !value)}>{maximized ? <Minimize2 size={16}/> : <Maximize2 size={16}/>}</button>}
          {!popup && <button type="button" title={collapsed ? 'Expandir painel' : 'Recolher painel'} aria-label={collapsed ? 'Expandir painel' : 'Recolher painel'} onClick={() => setCollapsed(value => !value)}>{collapsed ? <ChevronUp size={16}/> : <ChevronDown size={16}/>}</button>}
        </div>
      </div>}
      <div className="terminal-dock-content" hidden={collapsed && !popup}>{children(popup?.document ?? document)}</div>
    </section>, host)}
  </>;
}
