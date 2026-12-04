import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { AppWindow, ChevronDown, ChevronUp, Layers, Maximize2, Minimize2, PanelBottom } from 'lucide-react';
import './terminal-layout.css';

type Placement = 'docked' | 'overlay';
const MIN_HEIGHT = 240;
const settingsKey = 'arsenal-terminal-layout';
const available = () => Math.max(MIN_HEIGHT, window.innerHeight - 118);
const clamp = (value: number) => Math.min(Math.max(value, MIN_HEIGHT), available());

function loadSettings(): { placement: Placement; height: number } {
  try {
    const settings = JSON.parse(localStorage.getItem(settingsKey) || '{}');
    return {
      placement: settings.placement === 'overlay' ? 'overlay' : 'docked',
      height: typeof settings.height === 'number' && Number.isFinite(settings.height) ? clamp(settings.height) : clamp(340),
    };
  } catch { return { placement: 'docked', height: clamp(340) }; }
}

export function TerminalLayout({ children, onError }: { children(host: Document): ReactNode; onError(message: string): void }) {
  const [settings, setSettings] = useState(loadSettings);
  const [popup, setPopup] = useState<Window | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [maximized, setMaximized] = useState(false);
  const [limit, setLimit] = useState(available);
  const [host] = useState(() => document.createElement('div'));
  const mount = useRef<HTMLDivElement>(null);
  const popupRef = useRef<Window | null>(null);
  const drag = useRef<{ y: number; height: number } | null>(null);
  const actualHeight = maximized ? limit : Math.min(settings.height, limit);

  useLayoutEffect(() => {
    mount.current?.appendChild(host);
    return () => host.remove();
  }, [host]);

  useEffect(() => {
    try { localStorage.setItem(settingsKey, JSON.stringify(settings)); } catch { /* Optional preference. */ }
  }, [settings]);

  useEffect(() => {
    const resize = () => setLimit(available());
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, []);

  function reattach(close = true) {
    const child = popupRef.current;
    if (!child) return;
    popupRef.current = null;
    mount.current?.appendChild(host);
    setPopup(null);
    if (close && !child.closed) child.close();
  }

  useEffect(() => window.arsenal.onEvent(event => {
    if (event.type === 'terminal-window-closed' && popupRef.current?.closed) reattach(false);
  }), [host]);

  function detach() {
    if (popupRef.current && !popupRef.current.closed) {
      popupRef.current.focus();
      return;
    }
    const child = window.open('about:blank', 'arsenal-terminal', 'popup');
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

  function place(placement: Placement) {
    if (popup) reattach();
    setSettings(previous => ({ ...previous, placement }));
    setCollapsed(false);
  }

  function resizeTo(height: number) {
    setMaximized(false);
    setSettings(previous => ({ ...previous, height: clamp(height) }));
  }

  host.className = 'terminal-host' + (popup ? ' detached' : '');
  return <>
    <div ref={mount}
      className={'terminal-mount ' + (popup ? 'terminal-placeholder' : settings.placement) + (collapsed ? ' collapsed' : '')}
      style={{ '--terminal-height': actualHeight + 'px' } as React.CSSProperties}>
      {popup && <button type="button" className="context-action" onClick={() => popup.focus()}><AppWindow size={15}/> Mostrar janela do terminal</button>}
    </div>
    {createPortal(<section className={'terminal-dock' + (collapsed && !popup ? ' collapsed' : '')} aria-label="Terminal">
      {!popup && !collapsed && <div className="terminal-resize" tabIndex={0} role="separator" aria-orientation="horizontal"
        aria-label="Altura do terminal" aria-valuemin={MIN_HEIGHT} aria-valuemax={limit} aria-valuenow={actualHeight}
        onPointerDown={event => {
          if (event.button !== 0) return;
          event.preventDefault();
          drag.current = { y: event.clientY, height: actualHeight };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={event => { if (drag.current) resizeTo(drag.current.height + drag.current.y - event.clientY); }}
        onLostPointerCapture={() => { drag.current = null; }}
        onKeyDown={event => {
          if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
          event.preventDefault();
          resizeTo(event.key === 'Home' ? MIN_HEIGHT : event.key === 'End' ? limit : actualHeight + (event.key === 'ArrowUp' ? 24 : -24));
        }} />}
      <div className="terminal-toolbar">
        <strong>Terminal</strong>
        <div className="terminal-placement">
          <button type="button" title="Encaixar embaixo" aria-label="Encaixar embaixo" aria-pressed={!popup && settings.placement === 'docked'} onClick={() => place('docked')}><PanelBottom size={16}/></button>
          <button type="button" title="Sobrepor ao conteúdo" aria-label="Sobrepor ao conteúdo" aria-pressed={!popup && settings.placement === 'overlay'} onClick={() => place('overlay')}><Layers size={16}/></button>
          {!popup && <button type="button" title="Abrir em janela separada" aria-label="Abrir em janela separada" onClick={detach}><AppWindow size={16}/></button>}
          {!popup && !collapsed && <button type="button" title={maximized ? 'Restaurar altura' : 'Maximizar altura'} aria-label={maximized ? 'Restaurar altura' : 'Maximizar altura'} onClick={() => setMaximized(value => !value)}>{maximized ? <Minimize2 size={16}/> : <Maximize2 size={16}/>}</button>}
          {!popup && <button type="button" title={collapsed ? 'Expandir painel' : 'Recolher painel'} aria-label={collapsed ? 'Expandir painel' : 'Recolher painel'} onClick={() => setCollapsed(value => !value)}>{collapsed ? <ChevronUp size={16}/> : <ChevronDown size={16}/>}</button>}
        </div>
      </div>
      <div className="terminal-dock-content" hidden={collapsed && !popup}>{children(popup?.document ?? document)}</div>
    </section>, host)}
  </>;
}
