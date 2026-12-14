import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Terminal as XTerminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SerializeAddon } from '@xterm/addon-serialize';
import { ArrowDownToLine } from 'lucide-react';
import type { AgentSession as Session } from '../orchestrator/agents';
import { ErrorAlert } from '../../shared/ui/ui';
import { findTerminalMatches, TerminalSearch } from './terminal-search';

export function DockedTerminal({ session, active, host, target, canvas }: {
  session: Session; active: boolean; host: Document; target?: HTMLElement; canvas: boolean;
}) {
  const anchor = useRef<HTMLSpanElement>(null);
  const [container] = useState(() => document.createElement('div'));
  useLayoutEffect(() => {
    if (target) target.appendChild(container);
    else if (anchor.current) anchor.current.after(container);
    container.style.display = target ? 'flex' : 'contents';
    return () => container.remove();
  }, [container, target]);
  return <><span ref={anchor} hidden/>{createPortal(
    <Terminal session={session} active={Boolean(target) || active} host={target?.ownerDocument ?? host}
      autoFocus={!canvas}/>, container)}</>;
}

export const XTERM_THEME = { background: '#111419', foreground: '#d6dbe1', cursor: '#c4f06b', selectionBackground: '#56673a' };

export function Terminal({ session, active, host, autoFocus = true }: {
  session: Session; active: boolean; host: Document; autoFocus?: boolean;
}) {
  const pane = useRef<HTMLDivElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const terminal = useRef<XTerminal>();
  const screen = useRef('');
  const pending = useRef<string>();
  const match = useRef(0);
  const activeRef = useRef(active);
  activeRef.current = active;
  const bufferVersion = useRef(0);
  const matchCache = useRef<{ query: string; version: number; matches: { column: number; row: number; length: number }[] }>();
  const syncScrollRef = useRef<() => void>(() => {});
  const [searching, setSearching] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [clipboardError, setClipboardError] = useState('');
  const [scrolledBack, setScrolledBack] = useState(false);
  const writable = session.exitCode === undefined && !session.integrated && session.mode === 'interactive';

  function search(query: string, step: number) {
    const term = terminal.current;
    let matches: { column: number; row: number; length: number }[];
    if (!term || !query) {
      matches = [];
      matchCache.current = undefined;
    } else if (matchCache.current && matchCache.current.query === query && matchCache.current.version === bufferVersion.current) {
      matches = matchCache.current.matches;
    } else {
      matches = findTerminalMatches(term, query);
      matchCache.current = { query, version: bufferVersion.current, matches };
    }
    match.current = !step || !matches.length ? 0 : (match.current + step + matches.length) % matches.length;
    const result = matches[match.current];
    if (result) {
      term?.select(result.column, result.row, result.length);
      term?.scrollToLine(result.row);
    } else term?.clearSelection();
    return { index: match.current, count: matches.length };
  }

  async function copy() {
    setMenu(null);
    setClipboardError('');
    const selection = terminal.current?.getSelection();
    if (!selection) return;
    try { await window.arsenal.copyTerminal(selection); }
    catch (error) { setClipboardError(String(error)); }
  }

  async function paste() {
    setMenu(null);
    setClipboardError('');
    const term = terminal.current;
    try {
      const text = await window.arsenal.pasteTerminal();
      if (term && terminal.current === term && !term.options.disableStdin && text) {
        term.paste(text);
        term.focus();
      }
    } catch (error) { setClipboardError(String(error)); }
  }

  useLayoutEffect(() => {
    const element = root.current!;
    const owner = element.ownerDocument.defaultView ?? window;
    const reducedMotion = owner.matchMedia('(prefers-reduced-motion: reduce)');
    const term = new XTerminal({
      cursorBlink: !reducedMotion.matches,
      fontFamily: 'Cascadia Code, Consolas, monospace',
      fontSize: 13,
      lineHeight: 1.35,
      scrollback: 5000,
      theme: XTERM_THEME,
    });
    const addon = new FitAddon();
    const serialize = new SerializeAddon();
    term.loadAddon(addon);
    term.loadAddon(serialize);
    term.open(element);
    terminal.current = term;
    const updateCursor = () => { term.options.cursorBlink = !reducedMotion.matches; };
    reducedMotion.addEventListener('change', updateCursor);
    let wasScrolledBack = false;
    let scrollFrame: number | undefined;
    const updateScroll = () => {
      const { baseY, viewportY } = term.buffer.active;
      const next = viewportY < baseY;
      if (wasScrolledBack === next) return;
      wasScrolledBack = next;
      setScrolledBack(next);
    };
    syncScrollRef.current = updateScroll;
    const scheduleScrollUpdate = () => {
      if (!activeRef.current || scrollFrame !== undefined) return;
      scrollFrame = owner.requestAnimationFrame(() => {
        scrollFrame = undefined;
        updateScroll();
      });
    };
    setScrolledBack(false);
    // The viewport can scroll without a buffer scroll notification from xterm.
    element.addEventListener('scroll', scheduleScrollUpdate, true);
    const scroll = term.onScroll(scheduleScrollUpdate);
    const output = term.onWriteParsed(() => {
      bufferVersion.current++;
      scheduleScrollUpdate();
    });
    term.attachCustomKeyEventHandler(event => {
      if (event.type !== 'keydown' || !event.ctrlKey || event.altKey || event.metaKey) return true;
      const key = event.key.toLowerCase();
      if (key === 'f' && !event.shiftKey) { setMenu(null); setSearching(true); }
      else if (key === 'c' && event.shiftKey) void copy();
      else if (key === 'v' && event.shiftKey) void paste();
      else return true;
      event.preventDefault();
      return false;
    });
    let restoring = Boolean(screen.current);
    function completeChunk(chunk: string) {
      if (terminal.current === term && pending.current === chunk) {
        pending.current = undefined;
        window.arsenal.written(session.id);
      }
    }
    const outstanding = pending.current;
    if (screen.current || outstanding) {
      term.write(screen.current + (outstanding ?? ''), () => {
        restoring = false;
        if (outstanding) completeChunk(outstanding);
      });
      screen.current = '';
    }
    const input = term.onData(data => {
      if (restoring) return;
      for (let offset = 0; offset < data.length; offset += 32768) {
        window.arsenal.write(session.id, data.slice(offset, offset + 32768));
      }
    });
    const off = window.arsenal.onEvent(e => {
      if (e.id !== session.id || e.type !== 'data' || !e.data) return;
      const chunk = e.data;
      pending.current = chunk;
      term.write(chunk, () => completeChunk(chunk));
    });
    window.arsenal.attach(session.id);
    let frame = 0;
    let resizeTimer: number | undefined;
    let lastSize = '';
    const observer = new owner.ResizeObserver(() => {
      owner.cancelAnimationFrame(frame);
      frame = owner.requestAnimationFrame(() => {
        if (!element.clientWidth || !element.clientHeight) return;
        try { addon.fit(); } catch { return; }
        if (activeRef.current) updateScroll();
        const cols = term.cols;
        const rows = term.rows;
        const size = cols + ':' + rows;
        if (size !== lastSize) {
          lastSize = size;
          owner.clearTimeout(resizeTimer);
          resizeTimer = owner.setTimeout(() => {
            window.arsenal.resize(session.id, cols, rows);
          }, 100);
        }
      });
    });
    observer.observe(element);
    return () => {
      owner.cancelAnimationFrame(frame);
      owner.clearTimeout(resizeTimer);
      observer.disconnect();
      off();
      input.dispose();
      scroll.dispose();
      output.dispose();
      element.removeEventListener('scroll', scheduleScrollUpdate, true);
      if (scrollFrame !== undefined) owner.cancelAnimationFrame(scrollFrame);
      reducedMotion.removeEventListener('change', updateCursor);
      syncScrollRef.current = () => {};
      terminal.current = undefined;
      screen.current = serialize.serialize();
      term.dispose();
    };
  }, [session.id, host]);

  useEffect(() => {
    if (terminal.current) terminal.current.options.disableStdin = session.exitCode !== undefined || session.integrated || session.mode === 'background-subagent';
  }, [session.exitCode, session.integrated, session.mode, host]);

  useEffect(() => {
    if (!active) {
      setMenu(null);
      return;
    }
    syncScrollRef.current();
    const owner = host.defaultView ?? window;
    if (!autoFocus) return;
    const frame = owner.requestAnimationFrame(() => terminal.current?.focus());
    return () => owner.cancelAnimationFrame(frame);
  }, [active, host, autoFocus]);

  useEffect(() => {
    if (!menu) return;
    const onPointerDown = (event: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) setMenu(null);
    };
    host.addEventListener('pointerdown', onPointerDown);
    return () => host.removeEventListener('pointerdown', onPointerDown);
  }, [menu, host]);

  return <div ref={pane} className="terminal terminal-output-pane" style={{ display: active ? 'flex' : 'none' }}
    onKeyDownCapture={event => {
      if (autoFocus || (event.key !== 'F6' && (event.key !== 'Escape' || !event.ctrlKey || !event.shiftKey))) return;
      event.preventDefault();
      event.stopPropagation();
      pane.current?.closest('article')?.querySelector<HTMLButtonElement>('.agent-canvas-card-select')?.focus();
    }}>
    {active && (searching
      ? <TerminalSearch search={search} close={() => { setSearching(false); matchCache.current = undefined; terminal.current?.clearSelection(); terminal.current?.focus(); }}/>
      : <button className="terminal-find" type="button" title="Ctrl+F" onClick={() => { setMenu(null); setSearching(true); }}>Buscar na saída</button>)}
    <div className="terminal-screen" ref={root} onContextMenu={event => {
      event.preventDefault();
      const bounds = pane.current?.getBoundingClientRect();
      if (!bounds) { setMenu({ x: 8, y: 8 }); return; }
      const x = Math.max(8, Math.min(event.clientX - bounds.left, Math.max(8, bounds.width - 260)));
      const y = Math.max(8, Math.min(event.clientY - bounds.top, Math.max(8, bounds.height - 48)));
      setMenu({ x, y });
    }}/>
    {active && scrolledBack && !searching && !menu && <button type="button" className="terminal-jump"
      onClick={() => { terminal.current?.scrollToBottom(); terminal.current?.focus(); }}>
      <ArrowDownToLine size={15} aria-hidden="true"/> Ir para o fim
    </button>}
    {active && menu && <div ref={menuRef} className="terminal-clipboard" style={{ left: menu.x, top: menu.y }} onBlur={event => {
      if (!event.currentTarget.contains(event.relatedTarget)) setMenu(null);
    }} onKeyDown={event => { if (event.key === 'Escape') { setMenu(null); terminal.current?.focus(); } }}>
      <button type="button" autoFocus={terminal.current?.hasSelection()} onClick={() => void copy()} disabled={!terminal.current?.hasSelection()}>Copiar seleção</button>
      <button type="button" autoFocus={writable && !terminal.current?.hasSelection()} onClick={() => void paste()} disabled={!writable}>Colar no terminal</button>
      <button type="button" autoFocus={!writable && !terminal.current?.hasSelection()} onClick={() => { setMenu(null); terminal.current?.focus(); }}>Fechar</button>
    </div>}
    {active && clipboardError && <div className="terminal-clipboard-error"><ErrorAlert onDismiss={() => setClipboardError('')}>{clipboardError}</ErrorAlert></div>}
  </div>;
}
