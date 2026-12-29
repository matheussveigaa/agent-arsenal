import { Button, EmptyState, InlineNotice, LoadingState } from '../../shared/ui/ui';
import {
  AlertCircle, Bell, Bot, Coins, Ellipsis, Expand, GitFork, Info, Map as MapIcon, Maximize, MessageCircle, Minus, Network, PanelBottom, Plus,
  Shrink, Sparkles, Terminal, TerminalSquare, Undo2, User, Workflow, X,
} from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { CanvasSidebar } from './canvas-sidebar';
import { CanvasMinimap, type MinimapAreaItem, type MinimapCardItem, type MinimapLinkItem } from './canvas-minimap';
import { readMinimapVisible, writeMinimapVisible, type MinimapSize } from './canvas-minimap-model';
import { AreaColorPicker, AreaSessionPicker, CanvasActionMenu, CanvasAreaFrame } from './canvas-areas';
import {
  canvasBounds, createCanvasArea, fitAreaMembers, fitCanvasAreas, frameCanvasArea, moveCanvasArea, previewAreaCardDrag, resizeCanvasArea, transferAreaMembers,
  type AreaEdge, type AreaRequest, type CanvasArea,
} from './canvas-area-model';
import { ArchivedOutput, DeleteSessionButton, isSessionRunning, SessionProviderIcon, sessionTitle, type AgentSession, type SessionGroup } from './agents';
import type { ShellSession } from '../../../shared/ipc';
import {
  arrangeAreaSessions, arrangeCanvas, canvasAttention, canvasChatActivity, canvasCurve, canvasDetail, canvasLinks, canvasSessions, centerCanvas,
  canvasHasChat, canvasId, canvasStatus, canvasTokenSummary, centerCanvasAtZoom, formatCompactTokens, formatExactTokens, isShellCanvasId, placeCanvasNode, prepareCanvasNodes, readCanvasLayout,
  reconcileCanvasAreaLinks, resizeCanvasCard, shellCanvasId, writeCanvasLayout, zoomCanvas,
  type CanvasActivityKind, type CanvasCardEdge, type CanvasLayout, type CanvasPoint, type CanvasRect,
} from './agent-canvas-model';
import { ConversationMarkdown, useConversationPreview, type Conversation, type SessionActivity } from './orchestrator';
import { shortenPathsInText } from './chat-paths';
import { TokenUsageModal } from './token-usage-modal';
import type { TokenUsage } from '../../../shared/ipc';
import './agent-canvas.css';

function closeOutside(event: React.FocusEvent<HTMLDetailsElement>) {
  const next = event.relatedTarget as Element | null;
  if (next?.closest?.('dialog, [role="dialog"]') || event.currentTarget.contains(next)) return;
  event.currentTarget.open = false;
}

type Drag = {
  start: CanvasPoint; before: CanvasLayout; pointer: number; id?: string; cardEdge?: CanvasCardEdge; area?: CanvasArea; edge?: AreaEdge;
  ids: string[]; marquee?: CanvasRect | true; moved?: boolean; next?: CanvasLayout; drop?: string; sidebar?: boolean;
};
const noAreas: CanvasArea[] = [];
const CANVAS_FETCH_CONCURRENCY = 4;
const interactiveSurface = 'input, textarea, select, [contenteditable], .xterm, .agent-canvas-chat, dialog, [role="dialog"]';
const canvasSessionsForAreas = (sessions: AgentSession[]) => new Map(canvasSessions(sessions, [], 'all').map(session => [canvasId(session), session]));

function useCanvasConversations(sessions: AgentSession[]) {
  const [byId, setById] = useState<Map<string, Conversation>>(() => new Map());
  const tracked = useMemo(() => {
    const map = new Map<string, AgentSession>();
    for (const session of sessions) {
      if (canvasHasChat(session) || session.driver === 'antigravity') map.set(session.id, session);
    }
    return map;
  }, [sessions]);
  const trackedRef = useRef(tracked);
  trackedRef.current = tracked;
  const sessionKey = useMemo(
    () => [...tracked.values()].map(s => `${s.project}\t${s.contextId}\t${s.id}`).sort().join('\0'),
    [tracked],
  );

  useEffect(() => {
    if (typeof window === 'undefined' || !window.arsenal?.readConversation) return;
    let active = true;
    const timers = new Map<string, number>();
    const revisions = new Map<string, number>();

    // Com centenas de sessões salvas, buscar todas as conversas de uma vez travava a abertura do app.
    // As buscas passam por uma fila com poucas requisições simultâneas, começando pelas sessões abertas.
    const waiting: AgentSession[] = [];
    let inFlight = 0;
    const pump = () => {
      while (active && inFlight < CANVAS_FETCH_CONCURRENCY && waiting.length) {
        const next = waiting.shift()!;
        inFlight++;
        void fetchNow(next).finally(() => { inFlight--; pump(); });
      }
    };
    const fetchOne = (session: AgentSession) => {
      const index = waiting.findIndex(item => item.id === session.id);
      if (index >= 0) waiting.splice(index, 1);
      if (session.archived) waiting.push(session); else waiting.unshift(session);
      pump();
    };
    const fetchNow = async (session: AgentSession) => {
      const nextRev = (revisions.get(session.id) ?? 0) + 1;
      revisions.set(session.id, nextRev);
      try {
        const conversation = await window.arsenal.readConversation(session.project, session.contextId, session.id);
        if (!active || revisions.get(session.id) !== nextRev) return;
        setById(previous => {
          if (previous.get(session.id) === conversation) return previous;
          const next = new Map(previous);
          next.set(session.id, conversation);
          return next;
        });
      } catch { /* Missing or unavailable conversation stays absent. */ }
    };

    const schedule = (session: AgentSession) => {
      if (timers.has(session.id)) return;
      timers.set(session.id, window.setTimeout(() => {
        timers.delete(session.id);
        const current = trackedRef.current.get(session.id);
        if (current) void fetchOne(current);
      }, 60));
    };

    setById(previous => {
      let changed = false;
      const next = new Map<string, Conversation>();
      for (const [id, conv] of previous) {
        if (tracked.has(id)) next.set(id, conv);
        else changed = true;
      }
      return changed ? next : previous;
    });

    for (const session of tracked.values()) void fetchOne(session);

    const unsubscribe = window.arsenal.onEvent?.(event => {
      if (event.type === 'context-changed') {
        for (const session of trackedRef.current.values()) {
          if (session.archived) schedule(session);
        }
        return;
      }
      if (!event.id || !['conversation-changed', 'exit'].includes(event.type)) return;
      const session = trackedRef.current.get(event.id);
      if (session) schedule(session);
    });

    return () => {
      active = false;
      for (const timer of timers.values()) window.clearTimeout(timer);
      unsubscribe?.();
    };
  }, [sessionKey]);

  const usageById = useMemo(() => {
    const map = new Map<string, TokenUsage>();
    for (const [id, conv] of byId) {
      if (conv.usage) map.set(id, conv.usage);
    }
    return map;
  }, [byId]);

  return { conversationById: byId, usageById };
}

export function AgentCanvas(props: {
  reveal?: { id: string; launch?: boolean; chat?: boolean };
  onRevealed(): void;
  areaRequest?: AreaRequest;
  onAreaRequest(request: AreaRequest): void;
  onAreaHandled(): void;
  attentionSessions: AgentSession[];
  navigate(session: AgentSession, destination: string, chat?: boolean): void;
  project: string;
  projectPicker: ReactNode;
  contexts: { id: string; name: string }[];
  context: string;
  loading: boolean;
  groups: SessionGroup[];
  sessions: AgentSession[];
  visible: AgentSession[];
  hiddenIds: Set<string>;
  view: string;
  selected?: AgentSession;
  conversations: ReadonlyMap<string, AgentSession>;
  activity: Record<string, SessionActivity>;
  closing: string[];
  revision: number;
  pending?: { point?: CanvasPoint; starting: boolean };
  selectContext(id: string): void;
  selectView(id: string): void;
  select(id: string): void;
  openChat(session: AgentSession): void;
  closeChat(session: AgentSession): void;
  renderChat(session: AgentSession): ReactNode;
  terminalTarget(id: string, node: HTMLDivElement | null): void;
  launch(point?: CanvasPoint, areaId?: string): void;
  openHidden(): void;
  hide(session: AgentSession): void;
  stop(session: AgentSession): void;
  rename(session: AgentSession, host: Document): void;
  onDelete(session: AgentSession, host: Document): void;
  pinnedShells?: ShellSession[];
  shellCount?: number;
  canvasShellOpen?: boolean;
  onToggleShellDock?(): void;
  onNewShell?(point?: CanvasPoint): void;
  onUnpinShell?(id: string): void;
  onKillShell?(id: string): void;
  onFocusShell?(id: string): void;
  shellTarget?(id: string, node: HTMLDivElement | null): void;
  onOpenTerminalForSession?(session: AgentSession): void;
}) {
  const { project, context, loading, sessions, visible, view, selected, conversations, activity, closing, revision,
    pending, select, openChat, closeChat, renderChat, terminalTarget, reveal, onRevealed, attentionSessions,
    navigate, launch, hide, stop, onDelete, areaRequest, onAreaRequest, onAreaHandled,
    pinnedShells = [], shellCount = 0, canvasShellOpen = false, onToggleShellDock, onNewShell, onUnpinShell, onKillShell,
    shellTarget, onOpenTerminalForSession } = props;
  const pinnedShellIds = useMemo(() => pinnedShells.map(shell => shellCanvasId(shell.id)), [pinnedShells]);
  const pinnedShellMap = useMemo(() => new Map(pinnedShells.map(shell => [shellCanvasId(shell.id), shell])), [pinnedShells]);
  const viewport = useRef<HTMLDivElement>(null);
  const world = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag>();
  const loadedRevision = useRef(revision);
  const revisionLayout = useRef<CanvasLayout>();
  const hydrated = useRef(!loading);
  if (!loading) hydrated.current = true;
  const ignoreClick = useRef(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const saveFailedRef = useRef(false);
  const [layout, setLayout] = useState(() => prepareCanvasNodes(readCanvasLayout(project, context, view), visible, sessions, pinnedShellIds));
  const { camera } = layout;
  const [focusId, setFocusId] = useState<string>();
  const [dragging, setDragging] = useState<string>();
  const [smooth, setSmooth] = useState(false);
  const [history, setHistory] = useState<{ layout: CanvasLayout; organization?: boolean }[]>([]);
  const [marked, setMarked] = useState<string[]>();
  const [activeArea, setActiveArea] = useState<string>();
  const [editing, setEditing] = useState<string>();
  const [highlight, setHighlight] = useState<{ id: string }>();
  const [drop, setDrop] = useState<string>();
  const [marquee, setMarquee] = useState<CanvasRect>();
  const [menu, setMenu] = useState<{ trigger: HTMLElement; screen: CanvasPoint; point?: CanvasPoint; area?: CanvasArea }>();
  const [areaDialog, setAreaDialog] = useState<{ type: 'color' | 'members'; id: string }>();
  const [minimapOpen, setMinimapOpen] = useState(readMinimapVisible);
  const [viewportSize, setViewportSize] = useState<MinimapSize>({ width: 0, height: 0 });
  const [tokenModal, setTokenModal] = useState<AgentSession>();
  const { conversationById, usageById } = useCanvasConversations(sessions);
  const sidebarLayout = useMemo(() => view === 'all' ? undefined : readCanvasLayout(project, context, 'all'),
    [project, context, view, revision]);
  const areas = view === 'all' ? layout.areas ?? noAreas : sidebarLayout?.areas ?? noAreas;
  const areaOwners = useMemo(() => new Map(areas.flatMap(area => area.members.map(id => [id, area.id]))), [areas]);
  const listedSessions = useMemo(() => canvasSessionsForAreas(sessions), [sessions]);
  const executions = useMemo(() => {
    const byId = new Map<string, AgentSession[]>();
    for (const session of sessions) {
      const id = canvasId(session);
      const entries = byId.get(id);
      if (entries) entries.push(session);
      else byId.set(id, [session]);
    }
    return byId;
  }, [sessions]);
  const membersOf = (area: CanvasArea) => area.members.flatMap(id => listedSessions.get(id) ?? []);
  useEffect(() => {
    if (focusId && !visible.some(session => canvasId(session) === focusId) && !pinnedShellMap.has(focusId)) setFocusId(undefined);
  }, [focusId, visible, pinnedShellMap]);
  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const sync = () => setViewportSize(previous =>
      previous.width === element.clientWidth && previous.height === element.clientHeight
        ? previous : { width: element.clientWidth, height: element.clientHeight });
    sync();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(sync);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const focused = focusId && (visible.some(session => canvasId(session) === focusId) || pinnedShellMap.has(focusId)) ? focusId : undefined;
  const detail = focused ? 'full' : canvasDetail(camera.zoom);
  const waiting = attentionSessions.filter(session => canvasAttention(session, activity[session.id]));
  const links = useMemo(() => canvasLinks(visible, sessions), [visible, sessions]);
  const selection = selected && canvasId(selected);
  const related = new Set(links.filter(edge => edge.parent === selection || edge.child === selection)
    .flatMap(edge => [edge.parent, edge.child]));
  const historyEntry = history.at(-1);
  const dialogArea = areas.find(area => area.id === areaDialog?.id);
  const minimapAreas: MinimapAreaItem[] = view === 'all' ? areas.map(area => ({
    area,
    count: membersOf(area).length + area.members.filter(id => isShellCanvasId(id) && pinnedShellMap.has(id)).length,
    active: activeArea === area.id,
    highlight: highlight?.id === area.id,
  })) : [];
  const minimapCards: MinimapCardItem[] = [
    ...visible.flatMap(session => {
      const id = canvasId(session);
      const rect = layout.nodes[id];
      if (!rect) return [];
      const { tone, label } = canvasStatus(session, activity[session.id]);
      const attention = canvasAttention(session, activity[session.id]);
      const active = selected && canvasId(selected) === id;
      return [{
        id, sessionId: session.id, title: sessionTitle(session), rect,
        tone: attention ?? tone, statusLabel: label,
        selected: Boolean(marked ? marked.includes(id) : active),
      }];
    }),
    ...pinnedShells.flatMap(shell => {
      const id = shellCanvasId(shell.id);
      const rect = layout.nodes[id];
      if (!rect) return [];
      return [{
        id, sessionId: id, title: shell.title, rect,
        tone: shell.exited ? 'history' : 'running',
        statusLabel: shell.exited ? 'Encerrado' : 'Em execução',
        selected: Boolean(marked?.includes(id)),
      }];
    }),
  ];
  const minimapLinks: MinimapLinkItem[] = links.flatMap(({ parent, child }) => {
    const a = layout.nodes[parent], b = layout.nodes[child];
    return a && b ? [{ id: child, a, b, highlight: selection === parent || selection === child }] : [];
  });
  const hasMinimapContent = minimapCards.length > 0 || minimapAreas.length > 0;

  function toggleMinimap(next = !minimapOpen) {
    setMinimapOpen(next);
    writeMinimapVisible(next);
  }

  function toggleFocusId(id?: string) {
    const element = viewport.current;
    const node = element?.querySelector<HTMLElement>('[data-logical-id="' + CSS.escape(id ?? focused ?? '') + '"]');
    const before = node?.getBoundingClientRect();
    const target = node?.querySelector<HTMLElement>(id ? '.canvas-expand' : '.agent-canvas-card-select');
    target?.focus({ preventScroll: true });
    setFocusId(id);
    requestAnimationFrame(() => {
      if (!node?.isConnected || !before || node.ownerDocument.activeElement !== target) return;
      const after = node.getBoundingClientRect();
      if (after.width && after.height && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        const scale = id ? 1 : camera.zoom;
        const offset = `translate(${(before.left - after.left) / scale}px, ${(before.top - after.top) / scale}px)`;
        node.animate([{ transformOrigin: 'top left', transform: `${offset} scale(${before.width / after.width}, ${before.height / after.height})` },
          { transformOrigin: 'top left', transform: 'none' }], { duration: 200, easing: 'ease-out' });
      }
    });
  }

  function toggleFocus(session?: AgentSession) {
    const id = session && canvasId(session);
    if (session) openChat(session);
    toggleFocusId(id);
  }

  function focusShellNode(shellId: string) {
    const board = viewport.current;
    const nodeId = shellCanvasId(shellId);
    const rect = layout.nodes[nodeId];
    if (!board || !rect) return;
    setFocusId(undefined);
    setActiveArea(layout.areas?.find(area => area.members.includes(nodeId))?.id);
    setMarked(undefined);
    setSmooth(true);
    setLayout(previous => ({ ...previous, camera: centerCanvasAtZoom(rect, board.clientWidth, board.clientHeight, previous.camera) }));
    requestAnimationFrame(() => {
      board.querySelector<HTMLElement>('[data-logical-id="' + CSS.escape(nodeId) + '"] .agent-canvas-card-select')?.focus({ preventScroll: true });
    });
  }

  useLayoutEffect(() => {
    const board = viewport.current;
    if (!board || !reveal) return;
    const session = visible.find(item => item.id === reveal.id);
    if (!session) return;
    const id = canvasId(session);
    if (!layout.nodes[id]) return;
    const parent = links.find(link => link.child === id)?.parent;
    const next = reveal.launch ? centerCanvas(layout.nodes[id], board.clientWidth, board.clientHeight, camera,
      true, parent ? layout.nodes[parent] : undefined)
      : centerCanvasAtZoom(layout.nodes[id], board.clientWidth, board.clientHeight, camera);
    setFocusId(undefined);
    setActiveArea(layout.areas?.find(area => area.members.includes(id))?.id);
    setMarked(undefined);
    setSmooth(true);
    setLayout(previous => ({ ...previous, camera: next }));
    onRevealed();
    // Restore focus synchronously after changing folders. A delayed focus can steal
    // the first keyboard action from the sidebar menu on the following frame.
    const node = board.querySelector<HTMLElement>('[data-logical-id="' + CSS.escape(id) + '"]');
    const row = board.closest('.agent-canvas')?.querySelector<HTMLElement>(
      '[data-sidebar-session-id="' + CSS.escape(session.id) + '"]');
    const target = reveal.chat && canvasDetail(next.zoom) === 'full' ? node?.querySelector<HTMLElement>('.agent-canvas-chat')
      : !reveal.launch && row ? row : node?.querySelector<HTMLElement>('.agent-canvas-card-select');
    if (target && target === row) {
      row.closest("details")?.setAttribute("open", "");
      row.scrollIntoView({ block: "nearest" });
    }
    target?.focus({ preventScroll: true });
  }, [reveal, visible, layout.nodes, camera, links, onRevealed]);

  useLayoutEffect(() => {
    if (!drag.current) setLayout(previous => prepareCanvasNodes(previous, visible, sessions, pinnedShellIds));
  }, [visible, sessions, pinnedShellIds]);

  useLayoutEffect(() => {
    if (loadedRevision.current === revision) return;
    loadedRevision.current = revision;
    drag.current = undefined;
    setDragging(undefined);
    setDrop(undefined);
    setMarquee(undefined);
    const refreshed = prepareCanvasNodes(readCanvasLayout(project, context, view), visible, sessions, pinnedShellIds);
    revisionLayout.current = refreshed;
    setLayout(refreshed);
  }, [revision]);

  useLayoutEffect(() => {
    if (revisionLayout.current && revisionLayout.current !== layout) return;
    revisionLayout.current = undefined;
    if (!hydrated.current || drag.current) return;
    const failed = !writeCanvasLayout(project, context, view, layout);
    if (failed !== saveFailedRef.current) {
      saveFailedRef.current = failed;
      setSaveFailed(failed);
    }
  }, [project, context, view, loading, layout]);

  useEffect(() => {
    if (!smooth) return;
    const timer = window.setTimeout(() => setSmooth(false), 350);
    return () => window.clearTimeout(timer);
  }, [smooth, camera]);

  useEffect(() => {
    if (!highlight) return;
    const timer = window.setTimeout(() => setHighlight(undefined), 800);
    return () => window.clearTimeout(timer);
  }, [highlight]);

  useLayoutEffect(() => {
    if (!areaRequest || view !== 'all' || loading || !viewport.current?.clientWidth || !viewport.current.clientHeight) return;
    if ('create' in areaRequest) createArea();
    else if (areaRequest.member) addMembers(areaRequest.id, [areaRequest.member], true);
    else frameArea(areaRequest.id);
    onAreaHandled();
  }, [areaRequest, view, loading]);

  function remember(before = layout, organization?: boolean) {
    setHistory(previous => [...previous.slice(-29), { layout: before, organization }]);
  }

  function undo() {
    if (!historyEntry) return;
    setLayout(previous => {
      const nodes = { ...previous.nodes, ...historyEntry.layout.nodes };
      const newer = new Set(Object.keys(previous.nodes).filter(id => !historyEntry.layout.nodes[id]));
      const areas = historyEntry.layout.areas?.map(area => {
        const added = previous.areas?.find(entry => entry.id === area.id)?.members.filter(id => newer.has(id)) ?? [];
        return fitAreaMembers({ ...area, members: [...area.members.filter(id => listedSessions.has(id)), ...added] }, nodes);
      });
      return { ...historyEntry.layout, camera: historyEntry.organization ? historyEntry.layout.camera : previous.camera, nodes, areas };
    });
    setHistory(entries => entries.slice(0, -1));
    setEditing(undefined);
    setActiveArea(undefined);
    setMarked(undefined);
  }

  function boardPoint(client: CanvasPoint, current = camera): CanvasPoint {
    const bounds = viewport.current!.getBoundingClientRect();
    return { x: (client.x - bounds.left - current.x) / current.zoom, y: (client.y - bounds.top - current.y) / current.zoom };
  }

  function restingCamera() {
    if (!smooth || !world.current || focused) return camera;
    const transform = getComputedStyle(world.current).transform;
    const matrix = new DOMMatrixReadOnly(transform);
    return matrix.a > 0 ? { x: matrix.e, y: matrix.f, zoom: matrix.a } : camera;
  }

  function frameArea(id: string, target = layout) {
    const element = viewport.current;
    const area = target.areas?.find(entry => entry.id === id);
    if (!element?.clientWidth || !element.clientHeight || !area) return;
    setFocusId(undefined);
    setActiveArea(id);
    setMarked([]);
    setHighlight({ id });
    setSmooth(true);
    setLayout({ ...target, camera: frameCanvasArea(area.rect, element.clientWidth, element.clientHeight) });
  }

  function createArea(point?: CanvasPoint, ids: string[] = []) {
    if (view !== 'all') { onAreaRequest({ create: true }); return; }
    const board = viewport.current;
    if (!board) return;
    const bounds = board.getBoundingClientRect();
    const id = crypto.randomUUID();
    const grouped = createCanvasArea(layout, id, ids, point ?? boardPoint({
      x: bounds.left + bounds.width / 2 - 160 * camera.zoom,
      y: bounds.top + bounds.height / 2 - 96 * camera.zoom,
    }));
    remember();
    setEditing(id);
    frameArea(id, reconcileCanvasAreaLinks(grouped, sessions));
  }

  function changeArea(id: string, change: (area: CanvasArea) => CanvasArea) {
    remember();
    setLayout(previous => ({ ...previous, areas: previous.areas?.map(area => area.id === id ? change(area) : area) }));
  }

  function disband(id: string) {
    remember();
    setLayout(previous => ({ ...previous, areas: previous.areas?.filter(area => area.id !== id) }));
    setActiveArea(undefined);
    setEditing(undefined);
    viewport.current?.focus({ preventScroll: true });
  }

  function addMembers(id: string, members: string[], frame = false) {
    const fresh = members.filter(member => (listedSessions.has(member) || pinnedShellMap.has(member)) && areaOwners.get(member) !== id);
    if (!fresh.length) { if (frame) frameArea(id); return; }
    remember();
    const positioned = fresh.reduce((next, member) => placeCanvasNode(next, member), layout);
    const next = reconcileCanvasAreaLinks(transferAreaMembers(positioned, fresh, id, true), sessions);
    if (frame) frameArea(id, next);
    else { setActiveArea(id); setLayout(next); }
  }

  function updateZoom(point: CanvasPoint, zoom: number) {
    const current = restingCamera();
    setSmooth(false);
    setLayout(previous => ({ ...previous, camera: zoomCanvas(current, point, zoom) }));
  }

  function zoomCenter(scale: number) {
    const board = viewport.current;
    if (board) updateZoom({ x: board.clientWidth / 2, y: board.clientHeight / 2 }, scale);
  }

  function fit(target = layout) {
    const element = viewport.current;
    const nodes = [
      ...visible.flatMap(session => target.nodes[canvasId(session)] ?? []),
      ...pinnedShells.flatMap(shell => target.nodes[shellCanvasId(shell.id)] ?? []),
      ...(target.areas ?? []).map(area => area.rect),
    ];
    if (!element || !nodes.length) return;
    const left = Math.min(...nodes.map(node => node.x));
    const top = Math.min(...nodes.map(node => node.y));
    const right = Math.max(...nodes.map(node => node.x + node.width));
    const bottom = Math.max(...nodes.map(node => node.y + node.height));
    const zoom = Math.min(1, Math.max(1, element.clientWidth - 48) / (right - left),
      Math.max(1, element.clientHeight - 48) / (bottom - top));
    setSmooth(true);
    setLayout({ ...target, camera: { x: (element.clientWidth - (right + left) * zoom) / 2,
      y: (element.clientHeight - (bottom + top) * zoom) / 2, zoom } });
  }

  function begin(event: PointerEvent<HTMLElement>, options: Pick<Drag, 'id' | 'cardEdge' | 'area' | 'edge' | 'marquee'> = {}) {
    if (event.button !== 0 && event.button !== 1) return;
    if (focused || drag.current) return;
    const current = restingCamera();
    setSmooth(false);
    setHighlight(undefined);
    ignoreClick.current = false;
    const target = event.target as Element;
    target.setPointerCapture(event.pointerId);
    const before = { ...layout, camera: current };
    drag.current = { start: { x: event.clientX, y: event.clientY }, before, pointer: event.pointerId,
      ids: options.id ? (marked?.includes(options.id) && !options.cardEdge ? marked : [options.id]) : [], ...options };
    if (current !== camera) setLayout(before);
  }

  function move(event: PointerEvent<HTMLElement>) {
    const gesture = drag.current;
    if (!gesture || gesture.pointer !== event.pointerId) return;
    const dx = event.clientX - gesture.start.x;
    const dy = event.clientY - gesture.start.y;
    if (!gesture.moved && Math.hypot(dx, dy) < 4) return;
    gesture.moved = true;
    const { id, cardEdge, area, edge, before } = gesture;
    const x = dx / before.camera.zoom, y = dy / before.camera.zoom;
    let next: CanvasLayout;
    if (gesture.marquee) {
      const start = boardPoint(gesture.start, before.camera);
      gesture.marquee = { x: start.x + Math.min(0, x), y: start.y + Math.min(0, y), width: Math.abs(x), height: Math.abs(y) };
      setMarquee(gesture.marquee);
      return;
    }
    if (area) next = edge ? { ...before, areas: before.areas?.map(entry => entry.id === area.id
      ? resizeCanvasArea(area, before.nodes, edge, edge === 'n' || edge === 's' ? y : x) : entry) }
      : moveCanvasArea(before, area, x, y);
    else if (id) {
      const nodes = { ...before.nodes };
      for (const member of gesture.ids) {
        const node = before.nodes[member];
        if (!node) continue;
        nodes[member] = cardEdge
          ? resizeCanvasCard(node, cardEdge, x, y)
          : { ...node, x: node.x + x, y: node.y + y };
      }
      next = { ...before, nodes };
      if (cardEdge) next = fitCanvasAreas(next, gesture.ids);
      else if (view === 'all') {
        const hit = document.elementFromPoint(event.clientX, event.clientY);
        const sidebar = hit?.closest<HTMLElement>('[data-area-drop]')?.dataset.areaDrop;
        const overBoard = viewport.current?.contains(hit);
        const point = overBoard ? boardPoint({ x: event.clientX, y: event.clientY }, before.camera) : undefined;
        const { target, layout: preview } = previewAreaCardDrag(before, nodes, gesture.ids, point, sidebar);
        next = preview;
        gesture.drop = target;
        gesture.sidebar = !!sidebar;
        setDrop(target);
      }
      setDragging(id);
    } else next = { ...before, camera: { ...before.camera, x: before.camera.x + dx, y: before.camera.y + dy } };
    gesture.next = next;
    setLayout(next);
  }

  function end(cancel = false) {
    const gesture = drag.current;
    if (!gesture) return;
    drag.current = undefined;
    setDragging(undefined);
    setDrop(undefined);
    setMarquee(undefined);
    if (!gesture.moved) return;
    ignoreClick.current = true;
    if (cancel) { setLayout({ ...prepareCanvasNodes(gesture.before, visible, sessions, pinnedShellIds) }); return; }
    if (gesture.marquee && gesture.marquee !== true) {
      const selectionBox = gesture.marquee;
      setMarked([...visible.map(canvasId), ...pinnedShellIds].filter(id => {
        const rect = layout.nodes[id];
        return rect && rect.x < selectionBox.x + selectionBox.width && rect.x + rect.width > selectionBox.x &&
          rect.y < selectionBox.y + selectionBox.height && rect.y + rect.height > selectionBox.y;
      }));
      setActiveArea(undefined);
      return;
    }
    if (!gesture.next) return;
    if (gesture.id || gesture.area) remember(gesture.before);
    const next = gesture.sidebar ? transferAreaMembers(gesture.before, gesture.ids, gesture.drop, true) : gesture.next;
    const { id } = gesture;
    if (id && !gesture.cardEdge && view === 'all') {
      setActiveArea(next.areas?.find(area => area.members.includes(id))?.id);
    }
    const added = visible.some(session => !next.nodes[canvasId(session)]) || pinnedShellIds.some(shellId => !next.nodes[shellId]);
    setLayout({ ...(added || id && !gesture.cardEdge ? prepareCanvasNodes(next, visible, sessions, pinnedShellIds) : next) });
  }

  function openInline(session: AgentSession, card: HTMLElement | null) {
    openChat(session);
    requestAnimationFrame(() => card?.querySelector<HTMLElement>('.agent-canvas-chat')?.focus({ preventScroll: true }));
  }

  function dismissConversation(session: AgentSession, card: HTMLElement | null) {
    closeChat(session);
    card?.querySelector<HTMLElement>('.canvas-chat-toggle')?.focus({ preventScroll: true });
  }

  function closeMenu(restore: boolean) {
    if (restore) menu?.trigger.focus({ preventScroll: true });
    setMenu(undefined);
  }

  function menuActions() {
    if (!menu) return [];
    const area = menu.area;
    if (area) return [
      { label: 'Enquadrar área', run: () => frameArea(area.id) },
      { label: 'Renomear', run: () => setEditing(area.id) },
      { label: 'Alterar cor', run: () => setAreaDialog({ type: 'color', id: area.id }) },
      ...(!pending && !loading ? [{ label: 'Nova sessão nesta área', run: () => launch(undefined, area.id) }] : []),
      { label: 'Adicionar sessões…', run: () => setAreaDialog({ type: 'members', id: area.id }) },
      { label: 'Organizar sessões', run: () => {
        remember();
        frameArea(area.id, arrangeAreaSessions(layout, area, [...listedSessions.values()]));
      } },
      { label: 'Desagrupar', run: () => disband(area.id) },
    ];
    return [
      { label: pending ? 'Consultar lançamento' : 'Nova sessão', run: () => launch(menu.point) },
      ...(onNewShell ? [{ label: 'Novo terminal shell', run: () => onNewShell(menu.point) }] : []),
      { label: 'Criar área', run: () => createArea(view === 'all' ? menu.point : undefined) },
    ];
  }

  return <section className="agent-canvas panel" aria-label="Canvas" onKeyDownCapture={event => {
      const target = event.target as HTMLElement;
      if (event.defaultPrevented || target.closest('dialog, [role="dialog"], .agent-canvas-sidebar-menu, .canvas-search, .canvas-area-header input')) return;
      if ((event.ctrlKey || event.metaKey) && !event.altKey && !target.closest(interactiveSurface) && !focused && !drag.current) {
        const key = event.key.toLowerCase();
        if (key === 'g' && view === 'all') {
          const ids = marked ?? (selection ? [selection] : []);
          const area = activeArea ?? ids.map(id => areaOwners.get(id)).find(Boolean);
          if (event.shiftKey && area) disband(area);
          else if (!event.shiftKey && ids.length) createArea(undefined, ids);
          else return;
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        if (key === 'z' && !event.shiftKey && historyEntry) {
          event.preventDefault();
          event.stopPropagation();
          undo();
          return;
        }
      }
      if (!event.ctrlKey && !event.metaKey && !event.altKey && event.key.toLowerCase() === 'm'
        && !target.closest(interactiveSurface) && !focused && !drag.current) {
        event.preventDefault();
        event.stopPropagation();
        toggleMinimap();
        return;
      }
      if (event.key !== 'Escape') return;
      if (drag.current) { end(true); event.preventDefault(); event.stopPropagation(); return; }
      if (target.closest('.xterm')) return;
      const menu = (event.target as HTMLElement).closest<HTMLDetailsElement>('.canvas-popover[open]');
      if (menu) {
        menu.open = false;
        menu.querySelector('summary')?.focus();
      } else if (focused) toggleFocusId();
      else return;
      event.preventDefault();
      event.stopPropagation();
    }}>
    <CanvasSidebar {...props} onFocusShell={focusShellNode} areaSidebar={{ areas, sessions: listedSessions, shells: pinnedShellMap, active: activeArea, drop, disabled: loading,
      create: () => createArea(), frame: id => view === 'all' ? frameArea(id) : onAreaRequest({ id }),
      navigate: session => navigate(session, 'all'), navigateShell: focusShellNode, showHidden: props.openHidden,
      transfer: (id, member) => view === 'all' ? addMembers(id, [member]) : onAreaRequest({ id, member }),
    }}/>
    <div className="agent-canvas-main">
      <header className="agent-canvas-toolbar">
        <h1><Network size={17} aria-hidden="true"/> Canvas
          <span className="canvas-count">{visible.length} {visible.length === 1 ? 'sessão' : 'sessões'}</span>
        </h1>
        <div className="agent-canvas-toolbar-actions">
          {onToggleShellDock && (
            <button
              type="button"
              className="agent-canvas-terminal-toggle"
              aria-pressed={canvasShellOpen}
              title="Terminal (Ctrl+`)"
              onClick={onToggleShellDock}
            >
              <TerminalSquare size={15} aria-hidden="true" />
              <span>Terminal{shellCount > 0 ? ` (${shellCount})` : ''}</span>
            </button>
          )}
          <details className="canvas-popover canvas-inbox" onBlur={closeOutside}>
            <summary aria-live="polite" data-waiting={waiting.length > 0 || undefined}>
              <Bell size={15}/> Pendências ({waiting.length})
            </summary>
            <div>
              {!waiting.length && <p>Nenhuma pendência neste contexto.</p>}
              {waiting.map(item => <button className="context-action" key={item.id} onClick={event => {
                event.currentTarget.closest('details')!.open = false;
                navigate(item, visible.some(entry => entry.id === item.id) ? view : 'all', true);
              }}>
                <SessionProviderIcon session={item}/><span>{sessionTitle(item)}<small>{canvasStatus(item, activity[item.id]).label}</small></span>
              </button>)}
            </div>
          </details>
        </div>
      </header>
      <div className="agent-canvas-toolbar canvas-dock" hidden={!!focused}>
        <div className="agent-canvas-tools">
          <button className={visible.length || pending || layout.areas?.length ? 'primary ui-compact' : 'ui-secondary'} disabled={loading || pending?.starting}
            onClick={() => launch()}>
            <Plus size={15}/> {pending && !pending.starting ? 'Consultar lançamento' : 'Novo'}
          </button>
          <button className="context-action" aria-label="Diminuir zoom" onClick={() => zoomCenter(camera.zoom / 1.2)}><Minus size={15}/></button>
          <span aria-label="Zoom">{Math.round(camera.zoom * 100)}%</span>
          <button className="context-action" aria-label="Aumentar zoom" onClick={() => zoomCenter(camera.zoom * 1.2)}><Plus size={15}/></button>
          <button className="context-action" aria-label="Enquadrar todos" title="Enquadrar todos (0)" onClick={() => fit()}><Maximize size={15}/></button>
          <button className="context-action" title="Organizar por equipe" aria-label="Organizar por equipe"
            disabled={!visible.length && !pinnedShells.length && !layout.areas?.length} onClick={() => {
              remember(layout, true);
              fit(arrangeCanvas(layout, visible, sessions, pinnedShellIds));
            }}><Workflow size={16}/></button>
          <button type="button" className="context-action" aria-label="Minimapa" aria-pressed={minimapOpen}
            title="Minimapa (M)" disabled={!hasMinimapContent} onClick={() => toggleMinimap()}><MapIcon size={15}/></button>
          {historyEntry && <button className="context-action" title="Desfazer (Ctrl+Z)"
            aria-label={historyEntry.organization ? 'Desfazer organização' : 'Desfazer alteração no Canvas'} onClick={undo}><Undo2 size={15}/></button>}
        </div>
      </div>
      {saveFailed && <InlineNotice tone="error">Não foi possível salvar o layout do Canvas.</InlineNotice>}
      <div ref={viewport} className="agent-canvas-viewport" data-focus={!!focused || undefined}
        style={{ backgroundSize: (24 * Math.max(.55, camera.zoom)) + 'px ' + (24 * Math.max(.55, camera.zoom)) + 'px, cover',
          backgroundPosition: camera.x + 'px ' + camera.y + 'px, center' }} tabIndex={0} role="region" aria-label="Quadro de sessões"
        onPointerDown={event => {
          if (event.target === event.currentTarget) {
            event.currentTarget.focus({ preventScroll: true });
            if (event.button === 0 && !event.shiftKey) { setMarked([]); setActiveArea(undefined); }
            begin(event, { marquee: view === 'all' && event.shiftKey && event.button === 0 ? true : undefined });
          }
        }}
        onPointerMove={move} onPointerUp={event => { if (drag.current?.pointer === event.pointerId) end(); }}
        onPointerCancel={event => { if (drag.current?.pointer === event.pointerId) end(true); }}
        onLostPointerCapture={event => { if (drag.current?.pointer === event.pointerId) end(true); }}
        onContextMenu={event => {
          if (focused || event.target !== event.currentTarget) return;
          event.preventDefault();
          if (loading) return;
          event.currentTarget.focus({ preventScroll: true });
          const screen = { x: event.clientX, y: event.clientY };
          setMenu({ trigger: event.currentTarget, screen, point: boardPoint(screen, restingCamera()) });
        }}
        onWheel={event => {
          if (focused || event.target !== event.currentTarget) return;
          const current = restingCamera();
          setSmooth(false);
          setHighlight(undefined);
          const bounds = event.currentTarget.getBoundingClientRect();
          if (event.ctrlKey || event.altKey) {
            updateZoom({ x: event.clientX - bounds.left, y: event.clientY - bounds.top }, current.zoom * Math.exp(-event.deltaY / 400));
          } else {
            setLayout(previous => ({ ...previous, camera: { ...current, x: current.x - event.deltaX, y: current.y - event.deltaY } }));
          }
        }}
        onKeyDown={event => {
          if (focused || event.target !== event.currentTarget) return;
          if ((event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) && !loading) {
            event.preventDefault();
            const bounds = event.currentTarget.getBoundingClientRect();
            const screen = { x: bounds.left + 20, y: bounds.top + 20 };
            setMenu({ trigger: event.currentTarget, screen, point: boardPoint(screen, restingCamera()) });
          }
          if (event.key === '+' || event.key === '-') zoomCenter(camera.zoom * (event.key === '+' ? 1.2 : 1 / 1.2));
          if (event.key === '0') fit();
          if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) {
            event.preventDefault();
            const current = restingCamera();
            setSmooth(false);
            const dx = event.key === 'ArrowLeft' ? 56 : event.key === 'ArrowRight' ? -56 : 0;
            const dy = event.key === 'ArrowUp' ? 56 : event.key === 'ArrowDown' ? -56 : 0;
            setLayout(previous => ({ ...previous, camera: { ...current, x: current.x + dx, y: current.y + dy } }));
          }
        }}>
        {!visible.length && !pinnedShells.length && !pending && (view !== 'all' || !layout.areas?.length) && (loading
          ? <LoadingState className="agent-canvas-empty">Carregando sessões…</LoadingState>
          : <EmptyState density="plain" className="agent-canvas-empty" title="Nenhuma sessão nesta vista" icon={<Network size={32}/>}
            action={<div className="ui-actions">
              <Button variant="primary" onClick={() => launch()}><Plus size={14} aria-hidden="true"/> Novo</Button>
              {view !== 'all' && sessions.some(session => !props.hiddenIds.has(session.id)) &&
                <Button onClick={() => props.selectView('all')}>Limpar filtros</Button>}
              {props.hiddenIds.size > 0 && <Button onClick={props.openHidden}>Ver abas ocultas</Button>}
            </div>}>
            Crie uma sessão para começar ou use o menu do quadro para configurar uma área.
          </EmptyState>)}
        <div ref={world} className="agent-canvas-world" data-detail={detail} data-smooth={smooth && !focused || undefined}
          onTransitionEnd={event => { if (event.target === event.currentTarget) setSmooth(false); }}
          style={{ transform: focused ? 'none' : `translate(${camera.x}px, ${camera.y}px) scale(${camera.zoom})` }}>
          {!focused && view === 'all' && areas.map(area => {
            const areaMembers = membersOf(area);
            const areaShellCount = area.members.filter(id => isShellCanvasId(id) && pinnedShellMap.has(id)).length;
            return <CanvasAreaFrame key={area.id} area={area} members={areaMembers} memberCount={areaMembers.length + areaShellCount}
            activity={activity} usageById={usageById} active={activeArea === area.id} highlight={highlight?.id === area.id}
            drop={drop === area.id} editing={editing === area.id} far={detail === 'mini'} zoom={camera.zoom}
            select={() => { setActiveArea(area.id); setMarked([]); }}
            edit={() => setEditing(area.id)} finishEdit={name => {
              const next = name?.trim();
              if (next && next !== area.name) changeArea(area.id, entry => ({ ...entry, name: next }));
              setEditing(undefined);
            }}
            frame={() => frameArea(area.id)} menu={trigger => {
              const bounds = trigger.getBoundingClientRect();
              setActiveArea(area.id);
              setMenu({ trigger, area, screen: { x: bounds.left, y: bounds.bottom } });
            }}
            begin={(event, edge) => begin(event, { area, edge })}
            resize={(edge, delta) => changeArea(area.id, entry => resizeCanvasArea(entry, layout.nodes, edge, delta))}/>;
          })}
          {!focused && <svg className="canvas-edges" aria-hidden="true">
            {links.map(({ parent, child, session }) => {
              const a = layout.nodes[parent], b = layout.nodes[child];
              if (!a || !b) return null;
              const running = canvasStatus(session, activity[session.id]).tone === 'running';
              const curve = canvasCurve(a, b);
              return <g key={child} data-highlight={selection === parent || selection === child || undefined}>
                <path d={curve}/>
                {running && <path className="canvas-flow" d={curve}/>}
              </g>;
            })}
          </svg>}
          {visible.map(session => {
            const id = canvasId(session);
            const rect = layout.nodes[id];
            if (!rect) return null;
            const { tone, label } = canvasStatus(session, activity[session.id]);
            const active = selected && canvasId(selected) === id;
            const conversation = conversations.get(id);
            const title = sessionTitle(session);
            const canChat = canvasHasChat(session);
            const previous = executions.get(id)?.filter(entry => entry.id !== session.id) ?? [];
            const attention = canvasAttention(session, activity[session.id]);
            const maximized = focused === id;
            const compact = detail !== 'full';
            return <article hidden={!!focused && !maximized} data-maximized={maximized || undefined}
              data-tone={attention ?? tone} data-related={related.has(id) || undefined} data-dragging={dragging === id || undefined}
              data-compact={compact || undefined} key={id} className="agent-canvas-card" style={{ left: rect.x, top: rect.y, width: rect.width, height: rect.height }}
              data-session-id={session.id} data-logical-id={id} data-selected={(marked ? marked.includes(id) : active) || undefined} aria-label={title}>
              <button type="button" className="agent-canvas-card-select"
                title={compact ? 'Clique duas vezes para ampliar · Enter para abrir' : title}
                onDragStart={event => event.preventDefault()}
                onDoubleClick={() => { if (!maximized) toggleFocus(session); }}
                onClick={event => {
                  if (event.detail && ignoreClick.current) { ignoreClick.current = false; return; }
                  if (view === 'all' && (event.ctrlKey || event.metaKey || event.shiftKey)) {
                    const initial = marked ?? (selection ? [selection] : []);
                    setMarked(initial.includes(id) ? initial.filter(member => member !== id) : [...initial, id]);
                    setActiveArea(undefined);
                    return;
                  }
                  setMarked(undefined);
                  setActiveArea(areaOwners.get(id));
                  select(session.id);
                  if (compact && !event.detail) toggleFocus(session);
                }}
                onPointerDown={event => begin(event, { id })}>
                <SessionProviderIcon session={session}/><strong title={title}>{title}</strong>
                <span className={`agent-status tone-${tone}`}>{attention === 'question'
                  ? <MessageCircle size={13}/> : <i aria-hidden="true"/>}{label}</span>
              </button>
              {compact && detail === 'summary' && <CanvasSummary session={session} title={title}
                label={label} queued={activity[session.id]?.queued}
                conversation={canChat ? conversationById.get(session.id) : undefined} usage={usageById.get(session.id)}
                onOpenTokens={() => setTokenModal(session)}/>}
              {compact && detail === 'mini' && <CanvasMiniTokens usage={usageById.get(session.id)}
                onOpen={() => setTokenModal(session)}/>}
              <div className="agent-canvas-card-actions">
                <button className="context-action canvas-expand" type="button"
                  aria-label={maximized ? 'Sair do modo foco' : 'Modo foco'} title={maximized ? 'Sair do modo foco (Esc)' : 'Modo foco'}
                  onClick={() => { select(session.id); toggleFocus(maximized ? undefined : session); }}>
                  {maximized ? <Shrink size={15}/> : <Expand size={15}/>}
                </button>
                {!session.archived && !conversation && <button type="button" className="context-action" title="F6 volta ao cabeçalho" onClick={event => {
                  select(session.id);
                  const terminal = event.currentTarget.closest('article')?.querySelector<HTMLElement>('.xterm-helper-textarea');
                  terminal?.focus({ preventScroll: true });
                }}>{canChat ? 'Focar saída' : 'Focar terminal'}</button>}
                <button type="button" className="context-action canvas-chat-toggle" aria-expanded={Boolean(conversation)} onClick={event => {
                  const card = event.currentTarget.closest('article');
                  if (conversation) dismissConversation(session, card);
                  else openInline(session, card);
                }}>{conversation ? (canChat ? 'Fechar conversa' : 'Fechar detalhes') : (canChat ? 'Conversa' : 'Detalhes')}</button>
                <details className="canvas-popover canvas-more" onBlur={closeOutside}>
                  <summary aria-label="Mais ações" title="Mais ações"><Ellipsis size={17}/></summary>
                  <div>
                    {onOpenTerminalForSession && (
                      <button type="button" className="context-action" onClick={() => {
                        const details = document.activeElement?.closest<HTMLDetailsElement>('.canvas-popover');
                        if (details) details.open = false;
                        onOpenTerminalForSession(session);
                      }}>Abrir terminal aqui</button>
                    )}
                    <button type="button" className="context-action" disabled={closing.includes(session.id)} onClick={() => hide(session)}>Ocultar nó</button>
                    {isSessionRunning(session) && !session.archived && <button type="button" className="context-action"
                      disabled={closing.includes(session.id)} onClick={() => stop(session)}>Encerrar sessão</button>}
                    <DeleteSessionButton session={session} disabled={closing.includes(session.id)} onDelete={onDelete}/>
                  </div>
                </details>
              </div>
              <div className="agent-canvas-output" hidden={Boolean(conversation)}>
                {session.archived ? <ArchivedOutput key={session.id} session={session}/>
                  : <CanvasTerminalSlot id={session.id} mount={terminalTarget}/>}
              </div>
              {conversation && <div className="agent-canvas-chat terminal-dock" tabIndex={-1}
                role="region" aria-label={`Sessão ${sessionTitle(conversation)}`} onKeyDown={event => {
                  if (event.key !== 'Escape' || event.defaultPrevented || (event.target as HTMLElement).closest('dialog, [role="dialog"]')) return;
                  event.stopPropagation();
                  dismissConversation(session, event.currentTarget.closest('article'));
                }}>
                <div className="terminal-dock-content">{renderChat(conversation)}</div>
              </div>}
              {!!previous.length && <details className="agent-canvas-previous"><summary>Execuções anteriores ({previous.length})</summary>
                {previous.map(item => <button key={item.id} className="context-action"
                  onClick={event => openInline(item, event.currentTarget.closest('article'))}>{item.startedAt ? new Date(item.startedAt).toLocaleString() : item.id.slice(0, 8)}</button>)}
              </details>}
              {!maximized && (['se', 'n', 's', 'e', 'w'] as const).map(cardEdge => <button key={cardEdge} type="button"
                className="agent-canvas-resize" data-card-edge={cardEdge} tabIndex={cardEdge === 'se' ? undefined : -1}
                aria-label={cardEdge === 'se' ? `Redimensionar ${title}` : undefined}
                aria-hidden={cardEdge !== 'se' || undefined} onPointerDown={event => {
                  if (cardEdge !== 'se') event.preventDefault();
                  begin(event, { id, cardEdge });
                }}
                onKeyDown={event => {
                  if (cardEdge !== 'se' || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
                  event.preventDefault();
                  remember();
                  const dx = event.key === 'ArrowLeft' ? -24 : event.key === 'ArrowRight' ? 24 : 0;
                  const dy = event.key === 'ArrowUp' ? -24 : event.key === 'ArrowDown' ? 24 : 0;
                  const edge = event.shiftKey ? dx ? 'w' : 'n' : 'se';
                  setLayout(previous => fitCanvasAreas({ ...previous, nodes: {
                    ...previous.nodes, [id]: resizeCanvasCard(previous.nodes[id], edge, dx, dy),
                  } }, [id]));
                }}/>)}
            </article>;
          })}
          {pinnedShells.map(shell => {
            const id = shellCanvasId(shell.id);
            const rect = layout.nodes[id];
            if (!rect) return null;
            const tone = shell.exited ? 'history' : 'running';
            const statusLabel = shell.exited ? 'Encerrado' : 'Em execução';
            const maximized = focused === id;
            const compact = detail !== 'full';
            return (
              <article
                key={id}
                hidden={!!focused && !maximized}
                data-kind="shell"
                data-maximized={maximized || undefined}
                data-tone={tone}
                data-dragging={dragging === id || undefined}
                data-compact={compact || undefined}
                className="agent-canvas-card"
                style={{ left: rect.x, top: rect.y, width: rect.width, height: rect.height }}
                data-shell-id={shell.id}
                data-logical-id={id}
                data-selected={(marked ? marked.includes(id) : false) || undefined}
                aria-label={shell.title}
              >
                <button
                  type="button"
                  className="agent-canvas-card-select"
                  title={`${shell.title}\n${shell.cwd}`}
                  onDragStart={event => event.preventDefault()}
                  onDoubleClick={() => { if (!maximized) toggleFocusId(id); }}
                  onClick={event => {
                    if (event.detail && ignoreClick.current) { ignoreClick.current = false; return; }
                    if (view === 'all' && (event.ctrlKey || event.metaKey || event.shiftKey)) {
                      const initial = marked ?? [];
                      setMarked(initial.includes(id) ? initial.filter(member => member !== id) : [...initial, id]);
                      setActiveArea(undefined);
                      return;
                    }
                    setMarked(undefined);
                    setActiveArea(areaOwners.get(id));
                    if (compact && !event.detail) toggleFocusId(id);
                  }}
                  onPointerDown={event => begin(event, { id })}
                >
                  <TerminalSquare size={18} aria-hidden="true" />
                  <strong title={shell.title}>{shell.title}</strong>
                  <span className={`agent-status tone-${tone}`}><i aria-hidden="true" />{statusLabel}</span>
                </button>
                <div className="agent-canvas-card-actions">
                  <button
                    className="context-action canvas-expand"
                    type="button"
                    aria-label={maximized ? 'Sair do modo foco' : 'Modo foco'}
                    title={maximized ? 'Sair do modo foco (Ctrl+Shift+Esc ou clique aqui)' : 'Modo foco'}
                    onClick={() => toggleFocusId(maximized ? undefined : id)}
                  >
                    {maximized ? <Shrink size={15} /> : <Expand size={15} />}
                  </button>
                  <button
                    type="button"
                    className="context-action"
                    title="F6 volta ao cabeçalho"
                    onClick={event => {
                      const terminal = event.currentTarget.closest('article')?.querySelector<HTMLElement>('.xterm-helper-textarea');
                      terminal?.focus({ preventScroll: true });
                    }}
                  >
                    Focar terminal
                  </button>
                  {onUnpinShell && (
                    <button type="button" className="context-action" title="Voltar ao dock" onClick={() => onUnpinShell(shell.id)}>
                      <PanelBottom size={14} aria-hidden="true" /> Voltar ao dock
                    </button>
                  )}
                  {onKillShell && (
                    <button type="button" className="context-action" title="Encerrar terminal" onClick={() => onKillShell(shell.id)}>
                      <X size={14} aria-hidden="true" /> Encerrar
                    </button>
                  )}
                </div>
                <div className="agent-canvas-output">
                  {shellTarget && <CanvasTerminalSlot id={shell.id} mount={shellTarget} />}
                </div>
                {!maximized && (['se', 'n', 's', 'e', 'w'] as const).map(cardEdge => (
                  <button
                    key={cardEdge}
                    type="button"
                    className="agent-canvas-resize"
                    data-card-edge={cardEdge}
                    tabIndex={cardEdge === 'se' ? undefined : -1}
                    aria-label={cardEdge === 'se' ? `Redimensionar ${shell.title}` : undefined}
                    aria-hidden={cardEdge !== 'se' || undefined}
                    onPointerDown={event => {
                      if (cardEdge !== 'se') event.preventDefault();
                      begin(event, { id, cardEdge });
                    }}
                    onKeyDown={event => {
                      if (cardEdge !== 'se' || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
                      event.preventDefault();
                      remember();
                      const dx = event.key === 'ArrowLeft' ? -24 : event.key === 'ArrowRight' ? 24 : 0;
                      const dy = event.key === 'ArrowUp' ? -24 : event.key === 'ArrowDown' ? 24 : 0;
                      const edge = event.shiftKey ? dx ? 'w' : 'n' : 'se';
                      setLayout(previous => fitCanvasAreas({ ...previous, nodes: {
                        ...previous.nodes, [id]: resizeCanvasCard(previous.nodes[id], edge, dx, dy),
                      } }, [id]));
                    }}
                  />
                ))}
              </article>
            );
          })}
          {marquee && <div className="canvas-area-marquee" style={{
            left: marquee.x, top: marquee.y, width: marquee.width, height: marquee.height,
          }}/>}
          {pending && <div className="agent-canvas-marker" role="status" style={{ left: pending.point?.x ?? 0, top: pending.point?.y ?? 0 }}>
            {pending.starting ? 'Iniciando…' : 'Confirmação pendente'}
          </div>}
        </div>
        {minimapOpen && !focused && hasMinimapContent && <CanvasMinimap
          areas={minimapAreas} cards={minimapCards} links={minimapLinks}
          camera={camera} viewport={viewportSize}
          onCameraChange={(next, isSmooth) => {
            setHighlight(undefined);
            setSmooth(isSmooth);
            setLayout(previous => ({ ...previous, camera: next }));
          }}
          onSelectCard={(sessionId, rect) => {
            const element = viewport.current;
            const width = element?.clientWidth || viewportSize.width;
            const height = element?.clientHeight || viewportSize.height;
            const session = visible.find(entry => entry.id === sessionId);
            const logicalId = session ? canvasId(session) : sessionId;
            setMarked(undefined);
            setActiveArea(areaOwners.get(logicalId));
            setHighlight(undefined);
            if (!isShellCanvasId(sessionId)) select(sessionId);
            if (width > 0 && height > 0) {
              const current = restingCamera();
              setSmooth(true);
              setLayout(previous => ({ ...previous, camera: centerCanvasAtZoom(rect, width, height, current) }));
            }
          }}
          onFrameArea={id => frameArea(id)}
          onClose={() => toggleMinimap(false)}/>}
      </div>
    </div>
    {menu && createPortal(<CanvasActionMenu point={menu.screen} actions={menuActions()} close={closeMenu}/>, document.body)}
    {areaDialog?.type === 'members' && dialogArea && <AreaSessionPicker area={dialogArea} sessions={[...listedSessions.values()]}
      close={() => setAreaDialog(undefined)} add={ids => { addMembers(dialogArea.id, ids, true); setAreaDialog(undefined); }}/>}
    {areaDialog?.type === 'color' && dialogArea && <AreaColorPicker area={dialogArea}
      close={() => setAreaDialog(undefined)} change={color => {
        changeArea(dialogArea.id, area => ({ ...area, color }));
        setAreaDialog(undefined);
      }}/>}
    {tokenModal && <TokenUsageModal session={tokenModal} usage={usageById.get(tokenModal.id)}
      running={Boolean(conversationById.get(tokenModal.id)?.running ?? activity[tokenModal.id]?.running)}
      onClose={() => setTokenModal(undefined)}
      onOpenSubagent={subagentId => {
        setTokenModal(undefined);
        const target = sessions.find(entry => entry.id === subagentId);
        if (target) navigate(target, visible.some(entry => entry.id === target.id) ? view : 'all', true);
      }}/>}
  </section>;
}

const activityIcons: Record<CanvasActivityKind, typeof Bot> = {
  tool: Terminal,
  draft: Sparkles,
  assistant: Bot,
  user: User,
  handoff: GitFork,
  notice: Info,
  error: AlertCircle,
};

function useTokenFlash(total?: number) {
  const [flash, setFlash] = useState(false);
  const previous = useRef<number | undefined>(total);
  useEffect(() => {
    const prev = previous.current;
    previous.current = total;
    if (prev !== undefined && total !== undefined && total > prev) {
      setFlash(true);
      const timer = window.setTimeout(() => setFlash(false), 450);
      return () => window.clearTimeout(timer);
    }
  }, [total]);
  return flash;
}

function tokenTooltipText(tokens: ReturnType<typeof canvasTokenSummary>) {
  const parts = [`Total: ${formatExactTokens(tokens.total)} tokens`];
  if (tokens.input !== undefined && tokens.output !== undefined) {
    parts.push(`Entrada: ${formatExactTokens(tokens.input)} · Saída: ${formatExactTokens(tokens.output)}`);
  }
  if (tokens.subagentsCount > 0) {
    parts.push(`${tokens.subagentsCount} ${tokens.subagentsCount === 1 ? 'subagente' : 'subagentes'}`);
  }
  return parts.join(' · ');
}

function CanvasMiniTokens({ usage, onOpen }: { usage?: TokenUsage; onOpen(): void }) {
  const tokens = canvasTokenSummary(usage);
  const flash = useTokenFlash(tokens.total);
  if (!tokens.hasUsage) return null;
  const label = tokenTooltipText(tokens);
  return <button type="button" className="canvas-mini-tokens" data-flash={flash || undefined}
    aria-haspopup="dialog" title={label} aria-label={label}
    onPointerDown={event => event.stopPropagation()}
    onClick={event => { event.stopPropagation(); onOpen(); }}>
    <Coins size={12} aria-hidden="true"/>
    <span>{formatCompactTokens(tokens.total)} tok</span>
    {tokens.subagentsCount > 0 && <span className="canvas-subagent-badge">+{tokens.subagentsCount} sub</span>}
  </button>;
}

function CanvasSummary({ session, title, label, queued, conversation, usage, onOpenTokens }: {
  session: AgentSession; title: string; label: string; queued?: number;
  conversation?: Conversation; usage?: TokenUsage; onOpenTokens(): void;
}) {
  const preview = useConversationPreview(session.id, conversation?.preview);
  const activity = useMemo(
    () => canvasChatActivity(conversation, preview, value => shortenPathsInText(value, session.project)),
    [conversation, preview, session.project],
  );
  const task = session.task?.startsWith(title + '. ') ? session.task.slice(title.length + 2) : session.task;
  const rawTaskText = task?.trim();
  const taskText = useMemo(
    () => (rawTaskText ? shortenPathsInText(rawTaskText, session.project) : undefined),
    [rawTaskText, session.project],
  );
  const showTask = Boolean(taskText && taskText !== label);
  const tokens = canvasTokenSummary(usage);
  const flash = useTokenFlash(tokens.total);
  const ActivityIcon = activity ? activityIcons[activity.kind] : undefined;
  const isStreaming = activity?.kind === 'tool' || activity?.kind === 'draft';
  const tokenLabel = tokens.hasUsage ? tokenTooltipText(tokens) : undefined;
  const hasIoBar = tokens.inputShare + tokens.outputShare > 0;
  const hasSubBar = !hasIoBar && tokens.subagentsTotal > 0 && (tokens.total ?? 0) > 0;
  const orchShare = hasSubBar ? Math.max(0, Math.min(100, Math.round(((tokens.orchestratorTotal ?? 0) / (tokens.total ?? 1)) * 100))) : 0;

  return <div className="canvas-summary">
    {showTask && <p className="canvas-summary-task">{taskText}</p>}
    {activity && ActivityIcon && <div className="canvas-chat-activity" data-kind={activity.kind} aria-label="Atividade do chat">
      <div className="canvas-activity-head">
        <ActivityIcon size={13} aria-hidden="true"/>
        <strong>{activity.label}</strong>
        {isStreaming && <span className="canvas-live-bars" aria-hidden="true"><i/><i/><i/></span>}
      </div>
      <div key={activity.key} className="canvas-activity-body">
        <ConversationMarkdown text={activity.text} project={session.project} compact/>
      </div>
    </div>}
    {(hasIoBar || hasSubBar) && <div className="canvas-token-bar" aria-hidden="true">
      <span className="canvas-token-bar-primary" style={{ width: `${hasIoBar ? tokens.inputShare : orchShare}%` }}/>
      <span className="canvas-token-bar-secondary" style={{ width: `${hasIoBar ? tokens.outputShare : 100 - orchShare}%` }}/>
    </div>}
    <div className="canvas-summary-footer">
      <span className="canvas-summary-model">
        {session.skillName || session.effective?.model || session.model || session.name}
        {!!queued && ` · ${queued} na fila`}
      </span>
      {tokens.hasUsage && <button type="button" className="canvas-token-pill" data-flash={flash || undefined}
        aria-haspopup="dialog" title={tokenLabel} aria-label={tokenLabel}
        onPointerDown={event => event.stopPropagation()}
        onClick={event => { event.stopPropagation(); onOpenTokens(); }}>
        <span>∑ {formatCompactTokens(tokens.total)}</span>
        {tokens.input !== undefined && tokens.output !== undefined && (
          <span> · ↓ {formatCompactTokens(tokens.input)} · ↑ {formatCompactTokens(tokens.output)}</span>
        )}
        {tokens.subagentsCount > 0 && <span className="canvas-subagent-badge">+{tokens.subagentsCount} sub</span>}
      </button>}
    </div>
  </div>;
}

function CanvasTerminalSlot({ id, mount }: { id: string; mount(id: string, node: HTMLDivElement | null): void }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    mount(id, ref.current);
    return () => mount(id, null);
  }, [id, mount]);
  return <div className="agent-canvas-terminal" ref={ref}/>;
}
