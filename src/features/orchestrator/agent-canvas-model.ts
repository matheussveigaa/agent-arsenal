import { sessionStatus, sessionStatusTone, type AgentSession, type SessionGroup } from './agents';
import type { TokenUsage } from '../../../shared/ipc';
import type { Conversation, ConversationPreview, SessionActivity } from './orchestrator';
import { areaContainsCard, canvasBounds, canvasRectsOverlap, fitAreaMembers, fitCanvasAreas, moveCanvasArea, normalizeCanvasAreas, type AreaEdge, type CanvasArea } from './canvas-area-model';

export type CanvasPoint = { x: number; y: number };
export type CanvasRect = CanvasPoint & { width: number; height: number };
export type CanvasCamera = CanvasPoint & { zoom: number };
export type CanvasLayout = { camera: CanvasCamera; nodes: Record<string, CanvasRect>; areas?: CanvasArea[]; detached?: string[] };
export type CanvasCardEdge = AreaEdge | 'se';
export type CanvasLaunchKind = 'terminal' | 'orchestrator' | 'subagent';
export type CanvasOrigin = { project: string; context: string; view: string; kind: CanvasLaunchKind; point?: CanvasPoint; parent?: string; areaId?: string };
export const canvasId = (session: AgentSession) => session.canvasId ?? session.id;
export const shellCanvasId = (id: string) => 'shell:' + id;
export const isShellCanvasId = (nodeId: string) => nodeId.startsWith('shell:');

export function canvasHasChat(session: Pick<AgentSession, 'integrated' | 'mode'>) {
  return Boolean(session.integrated || session.mode === 'background-subagent');
}

export type CanvasActivityKind = 'tool' | 'draft' | 'assistant' | 'user' | 'handoff' | 'notice' | 'error';
export type CanvasChatActivity = { kind: CanvasActivityKind; key: string; label: string; text: string };

export function canvasChatActivity(
  conversation?: Conversation,
  live?: ConversationPreview,
  formatText?: (text: string) => string,
): CanvasChatActivity | undefined {
  const format = (value: string) => (formatText ? formatText(value) : value);
  const preview = live ?? conversation?.preview;
  const lastTool = preview?.tools.at(-1);
  const tool = lastTool?.title.trim();
  if (lastTool && tool) return { kind: 'tool', key: `tool:${lastTool.id}`, label: 'Em andamento', text: format(tool) };
  const lastDraft = preview?.drafts.at(-1);
  const draft = lastDraft?.text.trim();
  if (lastDraft && draft) return { kind: 'draft', key: `draft:${lastDraft.id}`, label: 'Respondendo', text: format(draft) };
  const entries = conversation?.entries ?? [];
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    const label = {
      assistant: 'Resposta', user: 'Você', handoff: 'Repasse', tool: 'Atividade',
      notice: 'Aviso', error: 'Erro', log: undefined,
    }[entry.kind];
    const text = (entry.summary || entry.text).trim();
    if (label && text && entry.kind !== 'log') {
      return { kind: entry.kind, key: `entry:${entry.seq ?? index}`, label, text: format(text) };
    }
  }
}

export type CanvasTokenSummary = {
  total?: number;
  input?: number;
  output?: number;
  orchestratorTotal?: number;
  subagentsTotal: number;
  subagentsCount: number;
  subagentsRunning: number;
  inputShare: number;
  outputShare: number;
  hasUsage: boolean;
};

const exactTokenFormatter = new Intl.NumberFormat('pt-BR');
const compactDecimalFormatter = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 1 });

export function formatExactTokens(value?: number): string {
  if (value === undefined || !Number.isFinite(value)) return '—';
  return exactTokenFormatter.format(Math.round(value));
}

export function formatCompactTokens(value?: number): string {
  if (value === undefined || !Number.isFinite(value)) return '—';
  const rounded = Math.max(0, Math.round(value));
  if (rounded < 1000) return String(rounded);
  if (rounded < 100_000) return `${compactDecimalFormatter.format(rounded / 1000)}k`;
  if (rounded < 999_500) return `${Math.round(rounded / 1000)}k`;
  return `${compactDecimalFormatter.format(rounded / 1_000_000)}M`;
}

export function canvasTokenSummary(usage?: TokenUsage): CanvasTokenSummary {
  const total = usage?.composition?.combined?.total ?? usage?.total ?? usage?.current ?? usage?.nativeTotal;
  const input = usage?.composition?.combined?.totals?.input ?? usage?.totals?.input ?? usage?.breakdown?.input;
  const output = usage?.composition?.combined?.totals?.output ?? usage?.totals?.output ?? usage?.breakdown?.output;
  const orchestratorTotal = usage?.composition?.orchestrator?.total ?? usage?.total;
  const subagentsTotal = usage?.composition?.subagents?.total ?? 0;
  const subagentsCount = usage?.composition?.subagents?.count ?? 0;
  const subagentsRunning = usage?.composition?.subagents?.runningCount ?? 0;
  const ioSum = (input ?? 0) + (output ?? 0);
  const inputShare = input !== undefined && output !== undefined && ioSum > 0 ? Math.round((input / ioSum) * 100) : 0;
  const outputShare = input !== undefined && output !== undefined && ioSum > 0 ? 100 - inputShare : 0;
  const hasUsage = (total ?? 0) > 0 || (input ?? 0) > 0 || (output ?? 0) > 0 || subagentsCount > 0;
  return {
    total, input, output, orchestratorTotal, subagentsTotal, subagentsCount, subagentsRunning,
    inputShare, outputShare, hasUsage,
  };
}

export type CanvasAreaTokenSummary = {
  total: number;
  input: number;
  output: number;
  hasIo: boolean;
  hasUsage: boolean;
};

export function canvasAreaTokenSummary(
  members: AgentSession[],
  usageById: ReadonlyMap<string, TokenUsage>,
): CanvasAreaTokenSummary {
  const coveredSubagentIds = new Set<string>();
  const parentsWithCombined = new Set<string>();
  for (const member of members) {
    const usage = usageById.get(member.id) ?? usageById.get(canvasId(member));
    if (!usage?.composition) continue;
    for (const item of usage.composition.subagents?.items ?? []) coveredSubagentIds.add(item.id);
    if ((usage.composition.subagents?.count ?? 0) > 0 || (usage.composition.subagents?.total ?? 0) > 0) {
      parentsWithCombined.add(member.id);
      parentsWithCombined.add(canvasId(member));
    }
  }
  let total = 0;
  let input = 0;
  let output = 0;
  let hasIo = false;
  let hasUsage = false;
  for (const member of members) {
    if (coveredSubagentIds.has(member.id) || (member.parentId && parentsWithCombined.has(member.parentId))) continue;
    const summary = canvasTokenSummary(usageById.get(member.id) ?? usageById.get(canvasId(member)));
    if (!summary.hasUsage) continue;
    hasUsage = true;
    total += summary.total ?? 0;
    if (summary.input !== undefined && summary.output !== undefined) {
      input += summary.input;
      output += summary.output;
      hasIo = true;
    }
  }
  return { total, input, output, hasIo, hasUsage };
}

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
      && Number.isFinite(saved.camera?.zoom) && saved.camera.zoom > 0 && saved.nodes) {
      return view === 'all' && saved.areas !== undefined
        ? { ...saved, areas: normalizeCanvasAreas(saved.areas).map(area => fitAreaMembers(area, saved.nodes)),
          ...(Array.isArray(saved.detached) ? { detached: saved.detached.filter(id => typeof id === 'string') } : {}) }
        : { camera: saved.camera, nodes: saved.nodes };
    }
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
    const existing = [...Object.values(layout.nodes), ...(layout.areas ?? []).map(area => area.rect)];
    let index = 0;
    while (existing.some(node => canvasRectsOverlap({ x, y, ...initialSize }, node, 16))) {
      index++;
      x = index % 3 * 452;
      y = Math.floor(index / 3) * 317;
    }
  }
  const nodes = { ...layout.nodes, [id]: { x, y, ...initialSize } };
  const owner = layout.areas?.find(area => area.members.includes(id));
  return owner ? { ...layout, nodes, areas: layout.areas?.map(area => area === owner ? fitAreaMembers(area, nodes) : area) }
    : { ...layout, nodes };
}

export function resizeCanvasCard(rect: CanvasRect, edge: CanvasCardEdge, dx: number, dy: number): CanvasRect {
  const left = edge === 'w' ? Math.min(rect.x + dx, rect.x + rect.width - 280) : rect.x;
  const top = edge === 'n' ? Math.min(rect.y + dy, rect.y + rect.height - 180) : rect.y;
  const right = rect.x + (edge.includes('e') ? Math.max(280, rect.width + dx) : rect.width);
  const bottom = rect.y + (edge.includes('s') ? Math.max(180, rect.height + dy) : rect.height);
  return { x: left, y: top, width: right - left, height: bottom - top };
}

export function zoomCanvas(camera: CanvasCamera, point: CanvasPoint, scale: number): CanvasCamera {
  const zoom = Math.max(Math.min(0.15, camera.zoom), Math.min(2, scale));
  return { x: point.x - (point.x - camera.x) * zoom / camera.zoom,
    y: point.y - (point.y - camera.y) * zoom / camera.zoom, zoom };
}

export function canvasStatus(session: AgentSession, activity?: SessionActivity) {
  const tone = sessionStatusTone(session);
  if (tone === 'running' && activity) {
    const attention = canvasAttention(session, activity);
    if (attention === 'approval') return { tone: 'handoff', label: 'Aguardando aprovação' };
    if (attention === 'question') return { tone: 'handoff', label: 'Aguardando resposta' };
    if (session.mode === 'interactive' && session.integrated && !activity.running) return { tone: 'history', label: 'Disponível' };
  }
  return { tone, label: sessionStatus(session) };
}

export function canvasDetail(zoom: number) {
  return zoom < 0.38 ? 'mini' : zoom < 0.75 ? 'summary' : 'full';
}

export function canvasAttention(session: AgentSession, activity?: SessionActivity) {
  if (sessionStatusTone(session) !== 'running') return;
  if (activity?.approvals) return 'approval';
  if (activity?.questions) return 'question';
}

export function centerCanvas(rect: CanvasRect, width: number, height: number, current: CanvasCamera,
  onlyOutside = false, parent?: CanvasRect): CanvasCamera {
  if (parent && onlyOutside) {
    const x = Math.min(rect.x, parent.x), y = Math.min(rect.y, parent.y);
    const pair = { x, y, width: Math.max(rect.x + rect.width, parent.x + parent.width) - x,
      height: Math.max(rect.y + rect.height, parent.y + parent.height) - y };
    const both = centerCanvas(pair, width, height, current, true);
    if (both.zoom >= .75) return both;
  }
  const left = current.x + rect.x * current.zoom;
  const top = current.y + rect.y * current.zoom;
  if (onlyOutside && current.zoom >= .75 && left >= 0 && top >= 0 &&
    left + rect.width * current.zoom <= width && top + rect.height * current.zoom <= height) return current;
  const zoom = Math.max(.15, Math.min(1, (width - 32) / rect.width, (height - 32) / rect.height));
  return centerCanvasAtZoom(rect, width, height, { ...current, zoom });
}

export function centerCanvasAtZoom(rect: CanvasRect, width: number, height: number, { zoom }: CanvasCamera): CanvasCamera {
  return { x: width / 2 - (rect.x + rect.width / 2) * zoom,
    y: height / 2 - (rect.y + rect.height / 2) * zoom, zoom };
}

export function canvasLinks(visible: AgentSession[], sessions: AgentSession[]) {
  const aliases = new Map(sessions.map(session => [session.id, canvasId(session)]));
  const ids = new Set(visible.map(canvasId));
  return visible.flatMap(session => {
    const parent = session.parentId && (aliases.get(session.parentId) ?? session.parentId);
    const child = canvasId(session);
    return parent && parent !== child && ids.has(parent) ? [{ parent, child, session }] : [];
  });
}

export function prepareCanvasNodes(layout: CanvasLayout, visible: AgentSession[], sessions: AgentSession[], extraIds: string[] = []): CanvasLayout {
  let placed = visible.reduce((next, session) => placeCanvasNode(next, canvasId(session)), layout);
  placed = extraIds.reduce((next, id) => placeCanvasNode(next, id), placed);
  return reconcileCanvasAreaLinks(placed, sessions, layout.nodes);
}

export function reconcileCanvasAreaLinks(layout: CanvasLayout, sessions: AgentSession[], saved = layout.nodes): CanvasLayout {
  const links = canvasLinks(canvasSessions(sessions, [], 'all'), sessions);
  const existingAreas = layout.areas ?? [];
  const owned = new Map(existingAreas.flatMap(area => area.members.map(id => [id, area.id] as const)));
  const areas = new Map(existingAreas.map(area => [area.id, area]));
  const detached = new Set(layout.detached);
  const nodes = { ...layout.nodes };
  const changed = new Set<string>();
  const inherited = new Set<string>();
  const ordered: ((typeof links)[number] & { areaId?: string })[] = [];
  const byChild = new Map(links.map(link => [link.child, link]));
  const visited = new Set<string>();

  function assign(link: (typeof links)[number]) {
    const { child, parent } = link;
    if (visited.has(child)) return;
    visited.add(child);
    const ancestor = byChild.get(parent);
    if (ancestor) assign(ancestor);
    const area = areas.get(owned.get(parent) ?? '');
    const owner = owned.get(child);
    if (!area) {
      if (!owner && !saved[child] && nodes[parent] && nodes[child]) ordered.push(link);
      return;
    }
    if (owner ? owner !== area.id : detached.has(child)) return;
    if (!owner) {
      areas.set(area.id, { ...area, members: [...area.members, child] });
      owned.set(child, area.id);
      changed.add(child);
      inherited.add(child);
    }
    ordered.push({ ...link, areaId: area.id });
  }

  for (const link of links) assign(link);
  const unplaced = new Set(ordered.filter(({ child, parent }) => nodes[parent] && !saved[child]).map(({ child }) => child));

  for (const { child, parent, areaId } of ordered) {
    const area = areaId === undefined ? undefined : areas.get(areaId);
    const anchor = nodes[parent], card = nodes[child];
    if (!anchor || !card) continue;
    unplaced.delete(child);
    const occupied = Object.entries(nodes).filter(([id]) => id !== child && !unplaced.has(id));
    if (area && saved[child] && (!inherited.has(child) || areaContainsCard(area, card)) && !occupied.some(([id, rect]) =>
      owned.get(id) === area.id && canvasRectsOverlap(card, rect))) continue;
    const next = { ...card, x: anchor.x + anchor.width + 48, y: anchor.y };
    const obstacles = occupied.map(([, rect]) => rect);
    if (!area) obstacles.push(...existingAreas.map(entry => entry.rect));
    const column = obstacles
      .filter(rect => next.x < rect.x + rect.width + 24 && next.x + next.width + 24 > rect.x)
      .sort((a, b) => a.y - b.y);
    for (const rect of column) {
      if (canvasRectsOverlap(next, rect, 24)) next.y = rect.y + rect.height + 24;
    }
    nodes[child] = next;
    changed.add(child);
  }

  if (!changed.size) return layout;
  return existingAreas.length ? fitCanvasAreas({ ...layout, nodes, areas: [...areas.values()] }, [...changed])
    : { ...layout, nodes };
}

export function canvasCurve(a: CanvasRect, b: CanvasRect) {
  const ax = a.x + a.width / 2, ay = a.y + a.height / 2;
  const bx = b.x + b.width / 2, by = b.y + b.height / 2;
  if (Math.abs(bx - ax) - (a.width + b.width) / 2 >= Math.abs(by - ay) - (a.height + b.height) / 2) {
    const direction = Math.sign(bx - ax);
    const start = ax + direction * a.width / 2, end = bx - direction * b.width / 2;
    const mid = (start + end) / 2;
    return `M${start},${ay} C${mid},${ay} ${mid},${by} ${end},${by}`;
  }
  const direction = Math.sign(by - ay);
  const start = ay + direction * a.height / 2, end = by - direction * b.height / 2;
  const mid = (start + end) / 2;
  return `M${ax},${start} C${ax},${mid} ${bx},${mid} ${bx},${end}`;
}

// Keep each delegation tree together, preserving custom card sizes and hidden nodes.
export function arrangeCanvas(layout: CanvasLayout, visible: AgentSession[], sessions: AgentSession[], extraIds: string[] = []) {
  if (layout.areas?.length) {
    const grouped = new Set(layout.areas.flatMap(area => area.members));
    let next: CanvasLayout = arrangeCanvas({ ...layout, areas: undefined },
      visible.filter(session => !grouped.has(canvasId(session))), sessions, extraIds.filter(id => !grouped.has(id)));
    next.areas = layout.areas;
    const loose = canvasBounds([
      ...visible.filter(session => !grouped.has(canvasId(session))).flatMap(session => next.nodes[canvasId(session)] ?? []),
      ...extraIds.filter(id => !grouped.has(id)).flatMap(id => next.nodes[id] ?? []),
    ]);
    let y = loose ? loose.y + loose.height + 64 : 0;
    const columns = Math.ceil(Math.sqrt(layout.areas.length));
    for (let index = 0; index < layout.areas.length; index += columns) {
      let x = 0;
      let height = 0;
      for (const area of layout.areas.slice(index, index + columns)) {
        next = moveCanvasArea(next, area, x - area.rect.x, y - area.rect.y);
        x += area.rect.width + 64;
        height = Math.max(height, area.rect.height);
      }
      y += height + 64;
    }
    return next;
  }
  const nodes = { ...layout.nodes };
  const links = canvasLinks(visible, sessions);
  const children = new Set(links.map(link => link.child));
  const placed = new Set<string>();
  let y = 0;
  function place(id: string, x: number) {
    const node = nodes[id];
    if (!node || placed.has(id)) return;
    placed.add(id);
    const top = y;
    for (const link of links) if (link.parent === id) place(link.child, x + node.width + 112);
    y = Math.max(y, top + node.height + 48);
    nodes[id] = { ...node, x, y: top + (y - top - 48 - node.height) / 2 };
  }
  const ids = [...visible.map(canvasId), ...extraIds];
  const parents = new Set(links.map(link => link.parent));
  for (const id of ids.filter(id => !children.has(id) && parents.has(id))) place(id, 0);
  for (const id of children) place(id, 0);
  const standalone = ids.filter(id => !placed.has(id) && nodes[id]);
  const columns = Math.ceil(Math.sqrt(standalone.length));
  for (let i = 0; i < standalone.length; i += columns) {
    let x = 0, height = 0;
    for (const id of standalone.slice(i, i + columns)) {
      nodes[id] = { ...nodes[id], x, y };
      x += nodes[id].width + 48;
      height = Math.max(height, nodes[id].height);
    }
    y += height + 48;
  }
  return { ...layout, nodes };
}

export function arrangeAreaSessions(layout: CanvasLayout, area: CanvasArea, sessions: AgentSession[]) {
  const members = new Set(area.members);
  const entries = sessions.filter(session => members.has(canvasId(session)));
  const memberNodes = area.members.filter(id => layout.nodes[id]);
  const arranged = arrangeCanvas({ ...layout, areas: undefined }, entries, sessions);
  const nodes = { ...arranged.nodes };
  const arrangedIds = new Set(entries.map(canvasId));
  let bottom = 0;
  for (const id of memberNodes.filter(id => arrangedIds.has(id))) {
    bottom = Math.max(bottom, nodes[id].y + nodes[id].height + 24);
    nodes[id] = { ...nodes[id], x: nodes[id].x + area.rect.x + 24, y: nodes[id].y + area.rect.y + 48 };
  }
  for (const id of memberNodes.filter(id => !arrangedIds.has(id))) {
    nodes[id] = { ...nodes[id], x: area.rect.x + 24, y: bottom + area.rect.y + 48 };
    bottom += nodes[id].height + 24;
  }
  return { ...layout, nodes, areas: layout.areas?.map(entry => entry === area ? fitAreaMembers(area, nodes) : entry) };
}
