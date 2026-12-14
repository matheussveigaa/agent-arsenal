import type { CanvasCamera, CanvasPoint, CanvasRect } from './agent-canvas-model';
import { canvasBounds } from './canvas-area-model';

export type MinimapSize = { width: number; height: number };
export type MinimapProjection = {
  bounds: CanvasRect;
  scale: number;
  offsetX: number;
  offsetY: number;
  size: MinimapSize;
};

export const minimapStorageKey = 'arsenal-canvas-minimap-v1';
export const defaultMinimapSize: MinimapSize = { width: 220, height: 140 };
const minimapPadding = 8;

export function readMinimapVisible(): boolean {
  try {
    return localStorage.getItem(minimapStorageKey) !== 'false';
  } catch {
    return true;
  }
}

export function writeMinimapVisible(visible: boolean): boolean {
  try {
    localStorage.setItem(minimapStorageKey, visible ? 'true' : 'false');
    return true;
  } catch {
    return false;
  }
}

export function viewportWorldRect(camera: CanvasCamera, viewport: MinimapSize): CanvasRect | undefined {
  if (viewport.width <= 0 || viewport.height <= 0 || camera.zoom <= 0) return undefined;
  return {
    x: -camera.x / camera.zoom,
    y: -camera.y / camera.zoom,
    width: viewport.width / camera.zoom,
    height: viewport.height / camera.zoom,
  };
}

export function computeMinimapProjection(
  rects: CanvasRect[],
  viewportRect?: CanvasRect,
  size: MinimapSize = defaultMinimapSize,
  padding = minimapPadding,
): MinimapProjection | undefined {
  const entries = viewportRect ? [...rects, viewportRect] : rects;
  const raw = canvasBounds(entries);
  if (!raw) return undefined;
  const margin = Math.max(48, Math.max(raw.width, raw.height) * 0.06);
  const bounds: CanvasRect = {
    x: raw.x - margin,
    y: raw.y - margin,
    width: Math.max(1, raw.width + margin * 2),
    height: Math.max(1, raw.height + margin * 2),
  };
  const innerWidth = Math.max(1, size.width - padding * 2);
  const innerHeight = Math.max(1, size.height - padding * 2);
  const scale = Math.min(innerWidth / bounds.width, innerHeight / bounds.height);
  return {
    bounds,
    scale,
    offsetX: (size.width - bounds.width * scale) / 2,
    offsetY: (size.height - bounds.height * scale) / 2,
    size,
  };
}

export function worldPointToMinimap(point: CanvasPoint, projection: MinimapProjection): CanvasPoint {
  return {
    x: projection.offsetX + (point.x - projection.bounds.x) * projection.scale,
    y: projection.offsetY + (point.y - projection.bounds.y) * projection.scale,
  };
}

export function worldRectToMinimap(
  rect: CanvasRect,
  projection: MinimapProjection,
  minSize?: MinimapSize,
): CanvasRect {
  let width = rect.width * projection.scale;
  let height = rect.height * projection.scale;
  let x = projection.offsetX + (rect.x - projection.bounds.x) * projection.scale;
  let y = projection.offsetY + (rect.y - projection.bounds.y) * projection.scale;
  if (minSize) {
    if (width < minSize.width) {
      x -= (minSize.width - width) / 2;
      width = minSize.width;
    }
    if (height < minSize.height) {
      y -= (minSize.height - height) / 2;
      height = minSize.height;
    }
  }
  return { x, y, width, height };
}

export function minimapPointToWorld(point: CanvasPoint, projection: MinimapProjection): CanvasPoint {
  return {
    x: projection.bounds.x + (point.x - projection.offsetX) / projection.scale,
    y: projection.bounds.y + (point.y - projection.offsetY) / projection.scale,
  };
}

export function cameraForMinimapPoint(
  worldPoint: CanvasPoint,
  viewport: MinimapSize,
  camera: CanvasCamera,
): CanvasCamera {
  return {
    x: viewport.width / 2 - worldPoint.x * camera.zoom,
    y: viewport.height / 2 - worldPoint.y * camera.zoom,
    zoom: camera.zoom,
  };
}

export function cameraForMinimapDrag(
  startCamera: CanvasCamera,
  deltaMinimap: CanvasPoint,
  projection: MinimapProjection,
): CanvasCamera {
  return {
    x: startCamera.x - (deltaMinimap.x / projection.scale) * startCamera.zoom,
    y: startCamera.y - (deltaMinimap.y / projection.scale) * startCamera.zoom,
    zoom: startCamera.zoom,
  };
}
