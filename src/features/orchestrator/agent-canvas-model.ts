import { sessionStatus, sessionStatusTone, type AgentSession, type SessionGroup } from './agents';
import type { SessionActivity } from './orchestrator';

export type CanvasPoint = { x: number; y: number };
export type CanvasRect = CanvasPoint & { width: number; height: number };
export type CanvasCamera = CanvasPoint & { zoom: number };
export type CanvasLayout = { camera: CanvasCamera; nodes: Record<string, CanvasRect> };
export type CanvasLaunchKind = 'terminal' | 'orchestrator' | 'subagent';
export type CanvasOrigin = { project: string; context: string; view: string; kind: CanvasLaunchKind; point?: CanvasPoint; parent?: string };
export const canvasId = (session: AgentSession) => session.canvasId ?? session.id;

export function canvasSessionInView(id: string | undefined, sessions: AgentSession[], nodes: AgentSession[]) {
  const session = sessions.find(entry => entry.id === id);
  return session && nodes.some(node => canvasId(node) === canvasId(session)) ? session : undefined;
}

export function canDelegateFromCanvas(origin: CanvasOrigin, parentIds: string[]) {
  return origin.parent ? parentIds.includes(origin.parent) : origin.view === 'all' && parentIds.length > 0;
}
const defaultCamera = { x: 24, y: 24, zoom: 1 };
const initialSize = { width: 420, height: 285 };
const keyFor = (project: string, context: string, view: string) =>
  'arsenal-canvas-v1:' + JSON.stringify([project, context, view]);

export function canvasFolders(groups: SessionGroup[]) {
  return groups.filter(group => !group.root || group.root.integrated || group.root.canvasRole === 'orchestrator' || group.children.length);
}

export function canvasSidebarSessions(view: string, nodes: AgentSession[]) {
  if (view === 'all') return [];
  return view === 'terminals' ? nodes : nodes.filter(session => session.id !== view);
}

export function canvasSidebarMenuPosition(point: CanvasPoint, size: { width: number; height: number },
  viewport: { width: number; height: number }): CanvasPoint {
  return {
    x: Math.max(0, Math.min(point.x, viewport.width - size.width)),
    y: Math.max(0, Math.min(point.y, viewport.height - size.height)),
  };
}

export function canvasSessions(sessions: AgentSession[], groups: SessionGroup[], view: string) {
  const folder = canvasFolders(groups).find(group => group.id === view);
  const entries = view === 'all' ? sessions : view === 'terminals'
    ? groups.filter(group => group.root && !group.root.integrated && group.root.canvasRole !== 'orchestrator'
      && !group.children.length).flatMap(group => group.root ?? [])
    : folder ? [...(folder.root ? [folder.root] : []), ...folder.children] : [];
  const byId = new Map<string, AgentSession>();
  for (const entry of entries) {
    const id = canvasId(entry);
    const previous = byId.get(id);
    if (!previous || previous.archived && (!entry.archived || (entry.startedAt ?? '') > (previous.startedAt ?? ''))) {
      byId.set(id, entry);
    }
  }
  return [...byId.values()];
}

export function readCanvasLayout(project: string, context: string, view: string): CanvasLayout {
  try {
    const saved: CanvasLayout = JSON.parse(localStorage.getItem(keyFor(project, context, view)) ?? 'null');
    if (saved && Number.isFinite(saved.camera?.x) && Number.isFinite(saved.camera?.y)
      && Number.isFinite(saved.camera?.zoom) && saved.camera.zoom > 0 && saved.nodes) return saved;
  } catch { /* A missing preference starts with an empty layout. */ }
  return { camera: defaultCamera, nodes: {} };
}

export function writeCanvasLayout(project: string, context: string, view: string, layout: CanvasLayout) {
  try {
    localStorage.setItem(keyFor(project, context, view), JSON.stringify(layout));
    return true;
  } catch {
    return false;
  }
}

export function placeCanvasNode(layout: CanvasLayout, id: string, point?: CanvasPoint): CanvasLayout {
  if (layout.nodes[id] && !point) return layout;
  let x = point?.x ?? 0;
  let y = point?.y ?? 0;
  if (!point) {
    const existing = Object.values(layout.nodes);
    let index = 0;
    while (existing.some(node => x < node.x + node.width + 16 && x + initialSize.width + 16 > node.x
      && y < node.y + node.height + 16 && y + initialSize.height + 16 > node.y)) {
      index++;
      x = index % 3 * 452;
      y = Math.floor(index / 3) * 317;
    }
  }
  return { ...layout, nodes: { ...layout.nodes, [id]: { x, y, ...initialSize } } };
}

export function zoomCanvas(camera: CanvasCamera, point: CanvasPoint, scale: number): CanvasCamera {
  const zoom = Math.max(0.15, Math.min(2, scale));
  return { x: point.x - (point.x - camera.x) * zoom / camera.zoom,
    y: point.y - (point.y - camera.y) * zoom / camera.zoom, zoom };
}

export function canvasStatus(session: AgentSession, activity?: SessionActivity) {
  const tone = sessionStatusTone(session);
  if (tone === 'running' && activity) {
    if (activity.approvals) return { tone: 'handoff', label: 'Aguardando aprovação' };
    if (activity.questions) return { tone: 'handoff', label: 'Aguardando resposta' };
    if (session.mode === 'interactive' && session.integrated && !activity.running) return { tone: 'history', label: 'Disponível' };
  }
  return { tone, label: sessionStatus(session) };
}
