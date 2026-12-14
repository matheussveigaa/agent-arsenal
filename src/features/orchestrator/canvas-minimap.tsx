import { X } from 'lucide-react';
import { useMemo, useRef, useState, type PointerEvent } from 'react';
import type { CanvasCamera, CanvasPoint, CanvasRect } from './agent-canvas-model';
import type { CanvasArea } from './canvas-area-model';
import {
  cameraForMinimapDrag, cameraForMinimapPoint, computeMinimapProjection, defaultMinimapSize,
  minimapPointToWorld, viewportWorldRect, worldPointToMinimap, worldRectToMinimap,
  type MinimapProjection, type MinimapSize,
} from './canvas-minimap-model';

export type MinimapCardItem = {
  id: string;
  sessionId: string;
  title: string;
  rect: CanvasRect;
  tone: string;
  statusLabel: string;
  selected: boolean;
};

export type MinimapAreaItem = {
  area: CanvasArea;
  count: number;
  active: boolean;
  highlight: boolean;
};

export type MinimapLinkItem = {
  id: string;
  a: CanvasRect;
  b: CanvasRect;
  highlight: boolean;
};

type MinimapHover = { label: string; detail: string };

type MinimapDrag = {
  pointer: number;
  mode: 'viewport' | 'jump';
  start: CanvasPoint;
  startCamera: CanvasCamera;
  projection: MinimapProjection;
  card?: MinimapCardItem;
  moved: boolean;
};

const cardMinSize: MinimapSize = { width: 5, height: 4 };

function clampLabel(text: string, width: number) {
  const maxChars = Math.floor((width - 6) / 5.2);
  if (maxChars < 3) return '';
  return text.length > maxChars ? text.slice(0, maxChars - 1) + '…' : text;
}

export function CanvasMinimap({
  areas, cards, links, camera, viewport, onCameraChange, onSelectCard, onFrameArea, onClose,
}: {
  areas: MinimapAreaItem[];
  cards: MinimapCardItem[];
  links: MinimapLinkItem[];
  camera: CanvasCamera;
  viewport: MinimapSize;
  onCameraChange(next: CanvasCamera, smooth: boolean): void;
  onSelectCard(sessionId: string, rect: CanvasRect): void;
  onFrameArea(areaId: string): void;
  onClose(): void;
}) {
  const svgRef = useRef<SVGSVGElement>(null);
  const dragRef = useRef<MinimapDrag>();
  const [dragging, setDragging] = useState(false);
  const [frozenProjection, setFrozenProjection] = useState<MinimapProjection>();
  const [hovered, setHovered] = useState<MinimapHover>();

  const vpWorld = useMemo(() => viewportWorldRect(camera, viewport), [camera, viewport]);
  const liveProjection = useMemo(() => {
    const rects = [...areas.map(entry => entry.area.rect), ...cards.map(card => card.rect)];
    if (!rects.length) return undefined;
    return computeMinimapProjection(rects, vpWorld, defaultMinimapSize);
  }, [areas, cards, vpWorld]);

  const projection = frozenProjection ?? liveProjection;
  if (!projection) return null;

  const vpRect = vpWorld ? worldRectToMinimap(vpWorld, projection) : undefined;
  const summaryParts = [
    ...(areas.length ? [`${areas.length} ${areas.length === 1 ? 'área' : 'áreas'}`] : []),
    `${cards.length} ${cards.length === 1 ? 'sessão' : 'sessões'}`,
  ];

  function toSvgPoint(event: PointerEvent<SVGSVGElement>): CanvasPoint {
    const bounds = svgRef.current!.getBoundingClientRect();
    const scaleX = bounds.width > 0 ? projection!.size.width / bounds.width : 1;
    const scaleY = bounds.height > 0 ? projection!.size.height / bounds.height : 1;
    return {
      x: (event.clientX - bounds.left) * scaleX,
      y: (event.clientY - bounds.top) * scaleY,
    };
  }

  function pointInRect(point: CanvasPoint, rect?: CanvasRect) {
    return Boolean(rect && point.x >= rect.x && point.y >= rect.y
      && point.x <= rect.x + rect.width && point.y <= rect.y + rect.height);
  }

  function handlePointerDown(event: PointerEvent<SVGSVGElement>) {
    event.stopPropagation();
    if (event.button !== 0 || viewport.width <= 0 || viewport.height <= 0) return;
    const start = toSvgPoint(event);
    const target = event.target as Element;
    const cardId = target.closest<SVGElement>('[data-minimap-card]')?.dataset.minimapCard;
    const card = cardId ? cards.find(entry => entry.id === cardId) : undefined;
    const onViewport = pointInRect(start, vpRect);
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = {
      pointer: event.pointerId,
      mode: onViewport ? 'viewport' : 'jump',
      start,
      startCamera: camera,
      projection: projection!,
      card,
      moved: false,
    };
    setFrozenProjection(projection);
    setDragging(true);
  }

  function handlePointerMove(event: PointerEvent<SVGSVGElement>) {
    const gesture = dragRef.current;
    if (!gesture || gesture.pointer !== event.pointerId) return;
    event.stopPropagation();
    const current = toSvgPoint(event);
    const dx = current.x - gesture.start.x;
    const dy = current.y - gesture.start.y;
    if (!gesture.moved && Math.hypot(dx, dy) < 3) return;
    gesture.moved = true;
    if (gesture.mode === 'viewport') {
      onCameraChange(cameraForMinimapDrag(gesture.startCamera, { x: dx, y: dy }, gesture.projection), false);
    } else {
      const worldPoint = minimapPointToWorld(current, gesture.projection);
      onCameraChange(cameraForMinimapPoint(worldPoint, viewport, gesture.startCamera), false);
    }
  }

  function finishDrag(event: PointerEvent<SVGSVGElement>, cancel = false) {
    const gesture = dragRef.current;
    if (!gesture || gesture.pointer !== event.pointerId) return;
    event.stopPropagation();
    dragRef.current = undefined;
    setDragging(false);
    setFrozenProjection(undefined);
    if (cancel) return;
    if (!gesture.moved) {
      if (gesture.card) {
        onSelectCard(gesture.card.sessionId, gesture.card.rect);
      } else {
        const worldPoint = minimapPointToWorld(gesture.start, gesture.projection);
        onCameraChange(cameraForMinimapPoint(worldPoint, viewport, gesture.startCamera), true);
      }
    }
  }

  return <aside className="canvas-minimap" aria-label="Minimapa do Canvas"
    data-dragging={dragging || undefined}
    onPointerDown={event => event.stopPropagation()}
    onWheel={event => event.stopPropagation()}
    onContextMenu={event => event.stopPropagation()}>
    <div className="canvas-minimap-header">
      <span className="canvas-minimap-label" title={hovered ? `${hovered.label} · ${hovered.detail}` : summaryParts.join(' · ')}>
        {hovered ? <><strong>{hovered.label}</strong><small>{hovered.detail}</small></> : summaryParts.join(' · ')}
      </span>
      <button type="button" className="context-action canvas-minimap-close" aria-label="Ocultar minimapa" title="Ocultar minimapa (M)"
        onClick={onClose}><X size={13}/></button>
    </div>
    <svg ref={svgRef} className="canvas-minimap-svg" role="application" tabIndex={0}
      aria-label="Navegar pelo minimapa"
      viewBox={`0 0 ${projection.size.width} ${projection.size.height}`}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={event => finishDrag(event)}
      onPointerCancel={event => finishDrag(event, true)}
      onLostPointerCapture={event => finishDrag(event, true)}
      onDoubleClick={event => {
        event.stopPropagation();
        const areaId = (event.target as Element).closest<SVGElement>('[data-minimap-area]')?.dataset.minimapArea;
        if (areaId) onFrameArea(areaId);
      }}
      onKeyDown={event => {
        if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
        event.preventDefault();
        event.stopPropagation();
        const step = 96;
        const dx = event.key === 'ArrowLeft' ? step : event.key === 'ArrowRight' ? -step : 0;
        const dy = event.key === 'ArrowUp' ? step : event.key === 'ArrowDown' ? -step : 0;
        onCameraChange({ ...camera, x: camera.x + dx, y: camera.y + dy }, false);
      }}>
      {areas.map(({ area, count, active, highlight }) => {
        const rect = worldRectToMinimap(area.rect, projection, { width: 8, height: 6 });
        const label = rect.width >= 36 && rect.height >= 16 ? clampLabel(area.name, rect.width) : '';
        const detail = `${count} ${count === 1 ? 'sessão' : 'sessões'}`;
        return <g key={area.id} className="canvas-minimap-area" data-minimap-area={area.id}
          data-color={area.color} data-active={active || undefined} data-highlight={highlight || undefined}
          onPointerEnter={() => setHovered({ label: area.name, detail })}
          onPointerLeave={() => setHovered(undefined)}>
          <rect x={rect.x} y={rect.y} width={rect.width} height={rect.height} rx={3}/>
          {label && <text x={rect.x + 3} y={rect.y + 9}>{label}</text>}
          <title>{`${area.name} (${detail})`}</title>
        </g>;
      })}
      {links.map(link => {
        const a = worldPointToMinimap({ x: link.a.x + link.a.width / 2, y: link.a.y + link.a.height / 2 }, projection);
        const b = worldPointToMinimap({ x: link.b.x + link.b.width / 2, y: link.b.y + link.b.height / 2 }, projection);
        return <line key={link.id} className="canvas-minimap-link" data-highlight={link.highlight || undefined}
          x1={a.x} y1={a.y} x2={b.x} y2={b.y}/>;
      })}
      {cards.map(card => {
        const rect = worldRectToMinimap(card.rect, projection, cardMinSize);
        return <rect key={card.id} className="canvas-minimap-card" data-minimap-card={card.id}
          data-tone={card.tone} data-selected={card.selected || undefined}
          x={rect.x} y={rect.y} width={rect.width} height={rect.height} rx={2}
          onPointerEnter={() => setHovered({ label: card.title, detail: card.statusLabel })}
          onPointerLeave={() => setHovered(undefined)}>
          <title>{`${card.title} · ${card.statusLabel}`}</title>
        </rect>;
      })}
      {vpRect && <rect className="canvas-minimap-viewport" data-minimap-viewport="true"
        x={vpRect.x} y={vpRect.y} width={Math.max(4, vpRect.width)} height={Math.max(4, vpRect.height)} rx={2}/>}
    </svg>
  </aside>;
}
