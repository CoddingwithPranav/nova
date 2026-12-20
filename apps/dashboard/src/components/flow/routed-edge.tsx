'use client';

import { memo, useMemo } from 'react';
import { BaseEdge, EdgeLabelRenderer, getBezierPath, useNodes, type EdgeProps } from '@xyflow/react';
import { roundedPath, routeAround, routeLabelPoint, type Rect } from '@homelab/workflow-engine';

export interface RoutedEdgeData extends Record<string, unknown> {
  /** Which lane a detour looks at first: a fan-out above the chain, a fan-in below it. */
  prefer?: 'above' | 'below';
}

/** Until a node has been measured, the size a tool node renders at. */
const FALLBACK = { width: 224, height: 96 };

/**
 * The canvas's edge: the ordinary bezier between neighbours, and a lane
 * around the nodes in between when the bezier would run through them
 * (`routeAround`, ADR-free geometry in workflow-engine). Recomputed from the
 * live node positions, so dragging a node re-routes whatever it now blocks.
 */
export const RoutedEdge = memo(function RoutedEdge(props: EdgeProps) {
  const { id, source, target, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, style, markerEnd, label, labelStyle, labelBgStyle, data } = props;
  const nodes = useNodes();

  const obstacles = useMemo<Rect[]>(
    () =>
      nodes
        .filter((node) => node.id !== source && node.id !== target && !node.hidden)
        .map((node) => ({
          x: node.position.x,
          y: node.position.y,
          width: node.measured?.width ?? node.width ?? FALLBACK.width,
          height: node.measured?.height ?? node.height ?? FALLBACK.height,
        })),
    [nodes, source, target],
  );

  const prefer = (data as RoutedEdgeData | undefined)?.prefer;
  const route = useMemo(
    () => routeAround({ x: sourceX, y: sourceY }, { x: targetX, y: targetY }, obstacles, prefer ? { prefer } : {}),
    [sourceX, sourceY, targetX, targetY, obstacles, prefer],
  );

  let path: string;
  let labelX: number;
  let labelY: number;
  if (route) {
    path = roundedPath(route);
    ({ x: labelX, y: labelY } = routeLabelPoint(route));
  } else {
    [path, labelX, labelY] = getBezierPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition });
  }

  return (
    <>
      <BaseEdge id={id} path={path} {...(style ? { style } : {})} {...(markerEnd ? { markerEnd } : {})} />
      {label ? (
        <EdgeLabelRenderer>
          <div
            className="nodrag nopan pointer-events-none absolute rounded-[3px] px-1 py-0.5 text-[10px]"
            style={{
              transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`,
              color: (labelStyle as { fill?: string } | undefined)?.fill,
              background: (labelBgStyle as { fill?: string } | undefined)?.fill ?? 'var(--color-panel)',
            }}
          >
            {label}
          </div>
        </EdgeLabelRenderer>
      ) : null}
    </>
  );
});
