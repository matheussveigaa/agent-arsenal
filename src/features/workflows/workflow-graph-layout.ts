export type GraphOutlet = {
  label: string;
  target: string | null;
  afterParallel: boolean;
  isLoop: boolean;
  isParallel: boolean;
};

export type GraphStepLike = {
  id: string;
};

export type GraphRect = {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
};

export type GraphEdge = {
  key: string;
  sourceId: string;
  targetId: string;
  d: string;
  arrow: string;
  active: boolean;
  back: boolean;
  parallel: boolean;
};

export type WorkflowColumnLayout<TStep extends GraphStepLike> = {
  columns: TStep[][];
  disconnected: TStep[];
  columnIndexByStep: Map<string, number>;
  backEdgeCount: number;
  skipEdgeCount: number;
};

export function computeWorkflowLayout<TStep extends GraphStepLike>(
  steps: TStep[],
  startId: string,
  getOutlets: (step: TStep) => GraphOutlet[],
): WorkflowColumnLayout<TStep> {
  const byId = new Map(steps.map(step => [step.id, step]));
  const originalIndex = new Map(steps.map((step, index) => [step.id, index]));
  const levels = new Map<string, number>();

  function assign(id: string, depth: number, path = new Set<string>()) {
    if (path.has(id) || !byId.has(id) || depth <= (levels.get(id) ?? -1)) return;
    levels.set(id, depth);
    const visited = new Set(path).add(id);
    for (const { target, afterParallel } of getOutlets(byId.get(id)!)) {
      if (target && byId.has(target)) {
        assign(target, depth + (afterParallel ? 2 : 1), visited);
      }
    }
  }

  if (byId.has(startId)) {
    assign(startId, 0);
  }

  const maxDepth = levels.size ? Math.max(...levels.values()) : 0;
  const rawColumns = Array.from({ length: maxDepth + 1 }, () => [] as TStep[]);
  const disconnected: TStep[] = [];

  for (const step of steps) {
    const depth = levels.get(step.id);
    if (depth === undefined) {
      disconnected.push(step);
    } else {
      rawColumns[depth].push(step);
    }
  }

  // Compact empty columns so there are never blank gaps between stages
  const columns = rawColumns.filter(column => column.length > 0);
  const columnIndexByStep = new Map<string, number>();
  columns.forEach((column, colIndex) => {
    column.forEach(step => columnIndexByStep.set(step.id, colIndex));
  });

  // Order steps within each column using parent outlet barycenters to minimize edge crossings
  const rowIndexByStep = new Map<string, number>();
  if (columns.length > 0) {
    columns[0].sort((a, b) => {
      if (a.id === startId) return -1;
      if (b.id === startId) return 1;
      return (originalIndex.get(a.id) ?? 0) - (originalIndex.get(b.id) ?? 0);
    });
    columns[0].forEach((step, idx) => rowIndexByStep.set(step.id, idx));
  }

  for (let col = 1; col < columns.length; col += 1) {
    const weights = new Map<string, number[]>();
    for (let prevCol = 0; prevCol < col; prevCol += 1) {
      columns[prevCol].forEach((sourceStep, sourceRow) => {
        getOutlets(sourceStep).forEach(({ target }, outletIdx) => {
          if (!target || columnIndexByStep.get(target) !== col) return;
          const list = weights.get(target) ?? [];
          list.push(sourceRow * 10 + outletIdx);
          weights.set(target, list);
        });
      });
    }

    columns[col].sort((a, b) => {
      const aWeights = weights.get(a.id);
      const bWeights = weights.get(b.id);
      const aScore = aWeights?.length ? aWeights.reduce((sum, val) => sum + val, 0) / aWeights.length : Number.POSITIVE_INFINITY;
      const bScore = bWeights?.length ? bWeights.reduce((sum, val) => sum + val, 0) / bWeights.length : Number.POSITIVE_INFINITY;
      if (aScore !== bScore) return aScore - bScore;
      return (originalIndex.get(a.id) ?? 0) - (originalIndex.get(b.id) ?? 0);
    });
    columns[col].forEach((step, idx) => rowIndexByStep.set(step.id, idx));
  }

  let backEdgeCount = 0;
  let skipEdgeCount = 0;
  for (const step of steps) {
    const sourceCol = columnIndexByStep.get(step.id);
    if (sourceCol === undefined) continue;
    for (const { target } of getOutlets(step)) {
      if (!target) continue;
      const targetCol = columnIndexByStep.get(target);
      if (targetCol === undefined) continue;
      if (target === step.id || targetCol <= sourceCol) {
        backEdgeCount += 1;
      } else if (targetCol > sourceCol + 1) {
        skipEdgeCount += 1;
      }
    }
  }

  return { columns, disconnected, columnIndexByStep, backEdgeCount, skipEdgeCount };
}

export function computeSurfacePadding(backEdgeCount: number, skipEdgeCount: number): { top: number; bottom: number } {
  const topLanes = Math.min(backEdgeCount + skipEdgeCount, 6);
  const bottomLanes = Math.min(skipEdgeCount, 4);
  return {
    top: 32 + topLanes * 16,
    bottom: 28 + bottomLanes * 16,
  };
}

export type EdgeEndpointInput = {
  key: string;
  sourceId: string;
  targetId: string;
  sourceCol: number | undefined;
  targetCol: number | undefined;
  startRect: GraphRect;
  endRect: GraphRect;
  active: boolean;
  isParallel: boolean;
};

function arrowPath(toX: number, toY: number): string {
  return `M ${toX - 6} ${toY - 4} L ${toX} ${toY} L ${toX - 6} ${toY + 4}`;
}

function roundedOrthogonalDetour(x: number, y: number, toX: number, toY: number, laneY: number, stub = 20): string {
  const r = 10;
  const x1 = x + stub;
  const x2 = toX - stub;
  const dir1 = laneY < y ? -1 : 1;
  const dir2 = toY > laneY ? 1 : -1;
  const dy1 = Math.abs(laneY - y);
  const dy2 = Math.abs(toY - laneY);
  const r1 = Math.min(r, dy1 / 2, stub / 2);
  const r2 = Math.min(r, dy2 / 2, stub / 2);

  if (x2 <= x1 + r1 + r2) {
    const midX = (x + toX) / 2;
    return `M ${x} ${y} C ${midX} ${y}, ${midX} ${laneY}, ${midX} ${laneY} S ${toX - stub} ${toY}, ${toX} ${toY}`;
  }

  return [
    `M ${x} ${y}`,
    `L ${x1 - r1} ${y}`,
    `Q ${x1} ${y} ${x1} ${y + dir1 * r1}`,
    `L ${x1} ${laneY - dir1 * r1}`,
    `Q ${x1} ${laneY} ${x1 + r1} ${laneY}`,
    `L ${x2 - r2} ${laneY}`,
    `Q ${x2} ${laneY} ${x2} ${laneY + dir2 * r2}`,
    `L ${x2} ${toY - dir2 * r2}`,
    `Q ${x2} ${toY} ${x2 + r2} ${toY}`,
    `L ${toX} ${toY}`,
  ].join(' ');
}

export function computeWorkflowEdges(
  endpoints: EdgeEndpointInput[],
  columnBounds: Map<number, { top: number; bottom: number }>,
): GraphEdge[] {
  const edges: GraphEdge[] = [];
  let backIndex = 0;
  let topSkipIndex = 0;
  let bottomSkipIndex = 0;

  for (const edge of endpoints) {
    const x = edge.startRect.right;
    const y = edge.startRect.top + edge.startRect.height / 2;
    const toX = edge.endRect.left;
    const toY = edge.endRect.top + edge.endRect.height / 2;
    const isSelf = edge.sourceId === edge.targetId;
    const hasCols = edge.sourceCol !== undefined && edge.targetCol !== undefined;
    const isForwardByCol = hasCols ? edge.targetCol! > edge.sourceCol! : toX > x + 6;
    const isBack = isSelf || !isForwardByCol || toX <= x + 6;

    if (isBack) {
      let obstacleTop = Math.min(edge.startRect.top, edge.endRect.top);
      if (hasCols) {
        const minCol = Math.min(edge.sourceCol!, edge.targetCol!);
        const maxCol = Math.max(edge.sourceCol!, edge.targetCol!);
        for (let col = minCol; col <= maxCol; col += 1) {
          const bounds = columnBounds.get(col);
          if (bounds) obstacleTop = Math.min(obstacleTop, bounds.top);
        }
      }
      const laneOffset = 20 + (backIndex % 5) * 15;
      backIndex += 1;
      const topY = Math.max(10, obstacleTop - laneOffset);
      const stub = 26;
      const d = [
        `M ${x} ${y}`,
        `C ${x + stub} ${y}, ${x + stub} ${topY}, ${x} ${topY}`,
        `L ${toX} ${topY}`,
        `C ${toX - stub} ${topY}, ${toX - stub} ${toY}, ${toX} ${toY}`,
      ].join(' ');

      edges.push({
        key: edge.key,
        sourceId: edge.sourceId,
        targetId: edge.targetId,
        d,
        arrow: arrowPath(toX, toY),
        active: edge.active,
        back: true,
        parallel: edge.isParallel,
      });
      continue;
    }

    const spansIntermediateColumns = hasCols && edge.targetCol! - edge.sourceCol! > 1;
    if (spansIntermediateColumns) {
      let obstacleTop = Number.POSITIVE_INFINITY;
      let obstacleBottom = Number.NEGATIVE_INFINITY;
      const bandTop = Math.min(y, toY) - 10;
      const bandBottom = Math.max(y, toY) + 10;
      let collides = false;

      for (let col = edge.sourceCol! + 1; col < edge.targetCol!; col += 1) {
        const bounds = columnBounds.get(col);
        if (!bounds) continue;
        obstacleTop = Math.min(obstacleTop, bounds.top);
        obstacleBottom = Math.max(obstacleBottom, bounds.bottom);
        if (bounds.bottom > bandTop && bounds.top < bandBottom) {
          collides = true;
        }
      }

      if (collides && Number.isFinite(obstacleTop) && Number.isFinite(obstacleBottom)) {
        const midY = (y + toY) / 2;
        const distTop = Math.abs(midY - obstacleTop);
        const distBottom = Math.abs(obstacleBottom - midY);
        const routeAbove = distTop <= distBottom;
        const laneY = routeAbove
          ? Math.max(12, obstacleTop - (16 + (topSkipIndex++ % 4) * 14))
          : obstacleBottom + (16 + (bottomSkipIndex++ % 4) * 14);

        edges.push({
          key: edge.key,
          sourceId: edge.sourceId,
          targetId: edge.targetId,
          d: roundedOrthogonalDetour(x, y, toX, toY, laneY, 22),
          arrow: arrowPath(toX, toY),
          active: edge.active,
          back: false,
          parallel: edge.isParallel,
        });
        continue;
      }
    }

    const bend = x + (toX - x) * 0.5;
    edges.push({
      key: edge.key,
      sourceId: edge.sourceId,
      targetId: edge.targetId,
      d: `M ${x} ${y} C ${bend} ${y}, ${bend} ${toY}, ${toX} ${toY}`,
      arrow: arrowPath(toX, toY),
      active: edge.active,
      back: false,
      parallel: edge.isParallel,
    });
  }

  return edges;
}
