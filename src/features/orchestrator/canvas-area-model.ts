import type { CanvasCamera, CanvasLayout, CanvasPoint, CanvasRect } from './agent-canvas-model';

export const areaColors = {
  teal: 'Verde', blue: 'Azul', violet: 'Violeta', amber: 'Âmbar', rose: 'Rosa',
} as const;
export type AreaColor = keyof typeof areaColors;
export type CanvasArea = { id: string; name: string; color: AreaColor; rect: CanvasRect; members: string[] };
export type AreaRequest = { id: string; member?: string } | { create: true };
export type AreaEdge = 'n' | 's' | 'e' | 'w';
const padding = 24;
const header = 48;
const minimum = { width: 320, height: 192 };

export function normalizeCanvasAreas(value: unknown): CanvasArea[] {
  if (!Array.isArray(value)) return [];
  const ids = new Set<string>();
  const assigned = new Set<string>();
  return value.flatMap(item => {
    const rect = item?.rect;
    if (typeof item?.id !== 'string' || !item.id || ids.has(item.id) ||
      typeof item.name !== 'string' || !item.name.trim() ||
      !rect || ![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) ||
      rect.width <= 0 || rect.height <= 0) return [];
    ids.add(item.id);
    const members = Array.isArray(item.members) ? item.members.filter((id: unknown) => {
      if (typeof id !== 'string' || !id || assigned.has(id)) return false;
      assigned.add(id);
      return true;
    }) : [];
    const color = Object.hasOwn(areaColors, item.color) ? item.color as AreaColor : 'teal';
    return [{ id: item.id, name: item.name, color, rect, members }];
  });
}

export function canvasBounds(rects: CanvasRect[]): CanvasRect | undefined {
  if (!rects.length) return;
  const x = Math.min(...rects.map(rect => rect.x));
  const y = Math.min(...rects.map(rect => rect.y));
  return { x, y, width: Math.max(...rects.map(rect => rect.x + rect.width)) - x,
    height: Math.max(...rects.map(rect => rect.y + rect.height)) - y };
}

function memberBounds(nodes: CanvasLayout['nodes'], members: string[]) {
  const bounds = canvasBounds(members.flatMap(id => nodes[id] ?? []));
  if (bounds) return { x: bounds.x - padding, y: bounds.y - header,
    width: bounds.width + padding * 2, height: bounds.height + header + padding };
}

export function fitAreaMembers(area: CanvasArea, nodes: CanvasLayout['nodes'], rect = area.rect): CanvasArea {
  const required = memberBounds(nodes, area.members);
  const next = canvasBounds(required ? [rect, required] : [rect])!;
  return { ...area, rect: { ...next, width: Math.max(minimum.width, next.width), height: Math.max(minimum.height, next.height) } };
}

export function fitCanvasAreas(layout: CanvasLayout, ids: string[]): CanvasLayout {
  if (!layout.areas?.some(area => area.members.some(id => ids.includes(id)))) return layout;
  return { ...layout, areas: layout.areas.map(area => area.members.some(id => ids.includes(id))
    ? fitAreaMembers(area, layout.nodes) : area) };
}

export function canvasRectsOverlap(a: CanvasRect, b: CanvasRect, gap = 0) {
  return a.x < b.x + b.width + gap && a.x + a.width + gap > b.x
    && a.y < b.y + b.height + gap && a.y + a.height + gap > b.y;
}

export function areaContainsCard(area: CanvasArea, card: CanvasRect) {
  return card.x >= area.rect.x + padding && card.y >= area.rect.y + header
    && card.x + card.width <= area.rect.x + area.rect.width - padding
    && card.y + card.height <= area.rect.y + area.rect.height - padding;
}

export function previewAreaCardDrag(before: CanvasLayout, nodes: CanvasLayout['nodes'], ids: string[],
  point?: CanvasPoint, sidebar?: string) {
  const areas = before.areas ?? [];
  const source = areas.find(area => area.members.includes(ids[0]));
  const inSource = source && point && areaAt([source], point);
  const target = sidebar ?? (point && !inSource ? areaAt(areas, point)?.id : undefined);
  const layout = { ...before, nodes };
  if (target) return { target, layout: sidebar ? layout : transferAreaMembers(layout, ids, target) };

  // Test departure against the original bounds, even while the frame grows around the card.
  const leaving = ids.filter(id => {
    const owner = areas.find(area => area.members.includes(id));
    return owner && nodes[id] && (!point || !canvasRectsOverlap(owner.rect, nodes[id]));
  });
  const remaining = leaving.length ? transferAreaMembers(layout, leaving) : layout;
  return { target: undefined, layout: fitCanvasAreas(remaining, ids) };
}

export function createCanvasArea(layout: CanvasLayout, id: string, ids: string[], point: CanvasPoint): CanvasLayout {
  const areas = layout.areas ?? [];
  let number = 1;
  const names = new Set(areas.map(area => area.name));
  while (names.has(`Área ${number}`)) number++;
  const members = [...new Set(ids)].filter(member => layout.nodes[member]);
  const initial = { ...point, ...minimum };
  if (!members.length) {
    const occupied = [...areas.map(area => area.rect), ...Object.values(layout.nodes)];
    while (occupied.some(rect => initial.x < rect.x + rect.width + padding && initial.x + initial.width + padding > rect.x &&
      initial.y < rect.y + rect.height + padding && initial.y + initial.height + padding > rect.y)) {
      initial.y += minimum.height + padding;
    }
  }
  const area = fitAreaMembers({ id, name: `Área ${number}`,
    color: (Object.keys(areaColors) as AreaColor[])[areas.length % Object.keys(areaColors).length],
    rect: memberBounds(layout.nodes, members) ?? initial, members }, layout.nodes);
  const detached = layout.detached?.filter(member => !members.includes(member));
  return { ...layout, ...(detached ? { detached } : {}),
    areas: [...areas.map(entry => ({ ...entry, members: entry.members.filter(member => !members.includes(member)) })), area] };
}

export function transferAreaMembers(layout: CanvasLayout, ids: string[], target?: string, relocate = false): CanvasLayout {
  const areas = layout.areas ?? [];
  const destination = areas.find(area => area.id === target);
  if (target && !destination) return layout;
  const moving = new Set(ids);
  const detached = new Set(layout.detached);
  for (const area of areas) for (const id of area.members) {
    if (!target && moving.has(id)) detached.add(id);
  }
  if (target) for (const id of moving) detached.delete(id);
  let nodes = layout.nodes;
  if (destination && relocate) {
    nodes = { ...nodes };
    let y = destination.rect.y + header;
    for (const member of destination.members) {
      const rect = nodes[member];
      if (rect) y = Math.max(y, rect.y + rect.height + padding);
    }
    for (const id of moving) {
      const node = nodes[id];
      if (!node || destination.members.includes(id)) continue;
      nodes[id] = { ...node, x: destination.rect.x + padding, y };
      y += node.height + padding;
    }
  }
  return { ...layout, nodes, ...(detached.size || layout.detached ? { detached: [...detached] } : {}), areas: areas.map(area => {
    if (area.id !== target) return { ...area, members: area.members.filter(id => !moving.has(id)) };
    return fitAreaMembers({ ...area, members: [...new Set([...area.members, ...moving])] }, nodes);
  }) };
}

export function nextAreaPoint(layout: CanvasLayout, area: CanvasArea): CanvasPoint {
  const occupied = memberBounds(layout.nodes, area.members);
  return { x: area.rect.x + padding, y: occupied ? occupied.y + occupied.height : area.rect.y + header };
}

export function areaAt(areas: CanvasArea[], point: CanvasPoint) {
  for (let index = areas.length - 1; index >= 0; index--) {
    const { rect } = areas[index];
    if (point.x >= rect.x && point.y >= rect.y && point.x <= rect.x + rect.width &&
      point.y <= rect.y + rect.height) return areas[index];
  }
}

export function moveCanvasArea(layout: CanvasLayout, area: CanvasArea, dx: number, dy: number): CanvasLayout {
  const nodes = { ...layout.nodes };
  for (const id of area.members) {
    const node = nodes[id];
    if (node) nodes[id] = { ...node, x: node.x + dx, y: node.y + dy };
  }
  return { ...layout, nodes, areas: layout.areas?.map(entry => entry.id === area.id
    ? { ...area, rect: { ...area.rect, x: area.rect.x + dx, y: area.rect.y + dy } } : entry) };
}

export function resizeCanvasArea(area: CanvasArea, nodes: CanvasLayout['nodes'], edge: AreaEdge, delta: number) {
  const { x, y, width, height } = area.rect;
  const left = edge === 'w' ? Math.min(x + delta, x + width - minimum.width) : x;
  const top = edge === 'n' ? Math.min(y + delta, y + height - minimum.height) : y;
  const right = edge === 'e' ? Math.max(x + width + delta, x + minimum.width) : x + width;
  const bottom = edge === 's' ? Math.max(y + height + delta, y + minimum.height) : y + height;
  return fitAreaMembers(area, nodes, { x: left, y: top, width: right - left, height: bottom - top });
}

export function frameCanvasArea(rect: CanvasRect, width: number, height: number): CanvasCamera {
  const margin = Math.min(64, width / 4, height / 4);
  const zoom = Math.min(1, (width - margin * 2) / rect.width, (height - margin * 2) / rect.height);
  return { x: (width - rect.width * zoom) / 2 - rect.x * zoom,
    y: (height - rect.height * zoom) / 2 - rect.y * zoom, zoom };
}
