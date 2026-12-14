import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { AppWindow, ChevronDown, ChevronUp, Maximize2, Minimize2, PanelBottom } from 'lucide-react';
import './terminal-layout.css';

export type ShellDockMode = 'sessions' | 'shell' | 'split';

const MIN_HEIGHT = 240;
const EMPTY_HEIGHT = 132;
const WORKSPACE_MIN_HEIGHT = 160;
const settingsKey = 'arsenal-terminal-layout';
const dockModeKey = 'arsenal-shell-dock-mode';
const splitRatioKey = 'arsenal-shell-split-ratio';

function loadHeight(): number | undefined {
  try {
    const settings = JSON.parse(localStorage.getItem(settingsKey) || '{}');
    if (typeof settings?.height === 'number' && Number.isFinite(settings.height)) return Math.max(EMPTY_HEIGHT, settings.height);
  } catch { /* Optional preference. */ }
  return undefined;
}

export function readShellDockMode(): ShellDockMode {
  try {
    const value = localStorage.getItem(dockModeKey);
    if (value === 'sessions' || value === 'shell' || value === 'split') return value;
  } catch { /* Optional preference. */ }
  return 'sessions';
}

export function writeShellDockMode(mode: ShellDockMode) {
  try { localStorage.setItem(dockModeKey, mode); } catch { /* Optional preference. */ }
}

function loadSplitRatio(): number {
  try {
    const raw = Number(localStorage.getItem(splitRatioKey));
    if (Number.isFinite(raw) && raw >= 0.2 && raw <= 0.8) return raw;
  } catch { /* Optional preference. */ }
  return 0.5;
}

export function TerminalLayout({
  children,
  shellPane,
  dockMode = 'sessions',
  onDockModeChange,
  onError,
  collapsed: controlledCollapsed,
  onCollapsedChange,
  embedded = false,
  canvas = false,
  canvasOpen = false,
  onCanvasClose,
  toolbarAction,
  compactWhenEmpty = false,
}: {
  children(host: Document): ReactNode;
  shellPane?(host: Document): ReactNode;
  dockMode?: ShellDockMode;
  onDockModeChange?(mode: ShellDockMode): void;
  onError(message: string): void;
  collapsed?: boolean;
  onCollapsedChange?(collapsed: boolean): void;
  embedded?: boolean;
  canvas?: boolean;
  canvasOpen?: boolean;
  onCanvasClose?(): void;
  toolbarAction?: ReactNode;
  compactWhenEmpty?: boolean;
}) {
  const [height, setHeight] = useState(loadHeight);
  const [splitRatio, setSplitRatio] = useState(loadSplitRatio);
  const [popup, setPopup] = useState<Window | null>(null);
  const [uncontrolledCollapsed, setUncontrolledCollapsed] = useState(false);
  const isCanvas = canvas || embedded;
  const hiddenInCanvas = isCanvas && !canvasOpen && !popup;
  const collapsed = !isCanvas && (controlledCollapsed ?? uncontrolledCollapsed);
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
  const splitRef = useRef<HTMLDivElement>(null);
  const popupRef = useRef<Window | null>(null);
  const drag = useRef<{ y: number; height: number; current: number } | null>(null);
  const splitDrag = useRef<{ x: number; width: number; ratio: number; current: number } | null>(null);
  const emptyDock = compactWhenEmpty && !popup && !isCanvas && dockMode === 'sessions';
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

  useEffect(() => {
    try { localStorage.setItem(splitRatioKey, String(splitRatio)); } catch { /* Optional preference. */ }
  }, [splitRatio]);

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
      if (!isCanvas) setCollapsed(false);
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

  function finishSplitDrag() {
    if (!splitDrag.current) return;
    const next = splitDrag.current.current;
    splitDrag.current = null;
    setSplitRatio(next);
  }

  const renderDoc = popup?.document ?? document;
  const showSessions = !isCanvas && dockMode !== 'shell';
  const showShell = Boolean(shellPane) && (isCanvas ? canvasOpen || Boolean(popup) : dockMode !== 'sessions');
  const isSplit = !isCanvas && dockMode === 'split' && Boolean(shellPane);

  const switcher = !isCanvas && onDockModeChange && (
    <div className="terminal-mode-switcher" role="group" aria-label="Modo do dock">
      {([
        ['sessions', 'Sessões'],
        ['shell', 'Shell'],
        ['split', 'Dividir'],
      ] satisfies [ShellDockMode, string][]).map(([mode, label]) => (
        <button
          key={mode}
          type="button"
          className={dockMode === mode ? 'active' : undefined}
          aria-pressed={dockMode === mode}
          onClick={() => {
            onDockModeChange(mode);
            if (collapsed) setCollapsed(false);
          }}
        >
          {label}
        </button>
      ))}
    </div>
  );

  return (
    <>
      <div
        ref={mount}
        hidden={hiddenInCanvas}
        className={'terminal-mount' + (popup ? ' terminal-placeholder' : '') + (collapsed ? ' collapsed' : '')}
        style={{ '--terminal-height': actualHeight + 'px' } as React.CSSProperties}
      >
        {popup && (
          <>
            <button type="button" className="context-action" onClick={() => popup.focus()}>
              <AppWindow size={15} /> Mostrar janela do terminal
            </button>
            <button type="button" className="context-action" onClick={() => reattach()}>
              <PanelBottom size={15} /> Encaixar embaixo
            </button>
          </>
        )}
      </div>
      {createPortal(
        <section
          className={'terminal-dock' + (collapsed && !popup ? ' collapsed' : '') + (compact ? ' terminal-dock--compact' : '')}
          aria-label={isCanvas ? 'Terminal shell' : 'Terminal'}
        >
          {!popup && !collapsed && (
            <div
              className="terminal-resize"
              tabIndex={0}
              role="separator"
              aria-orientation="horizontal"
              aria-label="Altura do terminal"
              aria-valuemin={effectiveMinimum}
              aria-valuemax={limit}
              aria-valuenow={actualHeight}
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
              }}
            />
          )}
          <div className="terminal-toolbar">
            <div className="terminal-toolbar-lead">
              <strong>Terminal</strong>
              {switcher}
              {toolbarAction}
            </div>
            <div className="terminal-placement">
              {popup && (
                <button type="button" title="Encaixar embaixo" aria-label="Encaixar embaixo" onClick={() => reattach()}>
                  <PanelBottom size={16} />
                </button>
              )}
              {!popup && (
                <button type="button" title="Abrir em janela separada" aria-label="Abrir em janela separada" onClick={detach}>
                  <AppWindow size={16} />
                </button>
              )}
              {!popup && !collapsed && (
                <button
                  type="button"
                  title={maximized ? 'Restaurar altura' : 'Maximizar altura'}
                  aria-label={maximized ? 'Restaurar altura' : 'Maximizar altura'}
                  onClick={() => setMaximized(value => !value)}
                >
                  {maximized ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
                </button>
              )}
              {!popup && (
                <button
                  type="button"
                  title={isCanvas ? 'Recolher terminal (Ctrl+`)' : collapsed ? 'Expandir painel' : 'Recolher painel'}
                  aria-label={isCanvas ? 'Recolher terminal' : collapsed ? 'Expandir painel' : 'Recolher painel'}
                  onClick={() => {
                    if (isCanvas) onCanvasClose?.();
                    else setCollapsed(value => !value);
                  }}
                >
                  {collapsed ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
                </button>
              )}
            </div>
          </div>
          <div className="terminal-dock-content" hidden={collapsed && !popup}>
            <div
              ref={splitRef}
              className={'terminal-split' + (isSplit ? ' is-split' : '')}
              style={{ '--terminal-split-ratio': String(splitRatio) } as React.CSSProperties}
            >
              <div className="terminal-split-pane terminal-split-sessions" hidden={!showSessions}>
                {children(renderDoc)}
              </div>
              {isSplit && (
                <div
                  className="terminal-split-resizer"
                  tabIndex={0}
                  role="separator"
                  aria-orientation="vertical"
                  aria-label="Proporção entre sessões e shell"
                  aria-valuemin={20}
                  aria-valuemax={80}
                  aria-valuenow={Math.round(splitRatio * 100)}
                  onPointerDown={event => {
                    if (event.button !== 0) return;
                    const width = splitRef.current?.clientWidth || 0;
                    if (!width) return;
                    event.preventDefault();
                    splitDrag.current = { x: event.clientX, width, ratio: splitRatio, current: splitRatio };
                    event.currentTarget.setPointerCapture(event.pointerId);
                  }}
                  onPointerMove={event => {
                    if (!splitDrag.current) return;
                    const delta = (event.clientX - splitDrag.current.x) / splitDrag.current.width;
                    const next = Math.min(0.8, Math.max(0.2, splitDrag.current.ratio + delta));
                    splitDrag.current.current = next;
                    splitRef.current?.style.setProperty('--terminal-split-ratio', String(next));
                  }}
                  onPointerUp={finishSplitDrag}
                  onLostPointerCapture={finishSplitDrag}
                  onKeyDown={event => {
                    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
                    event.preventDefault();
                    if (event.key === 'Home') setSplitRatio(0.2);
                    else if (event.key === 'End') setSplitRatio(0.8);
                    else setSplitRatio(prev => Math.min(0.8, Math.max(0.2, prev + (event.key === 'ArrowRight' ? 0.05 : -0.05))));
                  }}
                />
              )}
              {shellPane && (
                <div className="terminal-split-pane terminal-split-shell" hidden={!showShell}>
                  {shellPane(renderDoc)}
                </div>
              )}
            </div>
          </div>
        </section>,
        host,
      )}
    </>
  );
}
