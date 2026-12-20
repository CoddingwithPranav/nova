'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Background,
  BackgroundVariant,
  Controls,
  MiniMap,
  Panel,
  ReactFlow,
  ReactFlowProvider,
  addEdge,
  applyNodeChanges,
  useReactFlow,
  type Connection,
  type Edge,
  type EdgeChange,
  type NodeChange,
  type OnNodeDrag,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { LayoutGrid } from 'lucide-react';
import { layoutGraph } from '@homelab/workflow-engine';
import type {
  NodeRunDto,
  NodeRunStatus,
  ToolDto,
  UnresolvedBinding,
  WorkflowGraph,
} from '@homelab/shared';
import type { GraphProblem } from '@/lib/api';
import { useTheme } from '@/components/theme-provider';
import { NodePalette } from './node-palette';
import { NodeInspector } from './node-inspector';
import { BottomDock, type DockTarget } from './bottom-dock';
import { NodeTestPanel } from './node-test-panel';
import { EdgeInspector } from './edge-inspector';
import { RoutedEdge } from './routed-edge';
import { ToolNode, type ToolFlowNode } from './tool-node';
import { createNode, toFlowEdges, toFlowNodes, upstreamOptions } from './graph-mapping';
import type { GraphHistory } from './use-graph-history';

const NODE_TYPES = { tool: ToolNode };
/** Every edge is routed around the nodes between its ends (`routed-edge.tsx`). */
const EDGE_TYPES = { routed: RoutedEdge };

/**
 * The state palette, for the minimap.
 *
 * React Flow applies `nodeColor` as an SVG `fill`, which resolves a `var()`
 * like any other colour — so these are the tokens rather than copies of them,
 * and the minimap follows the theme instead of staying on the palette the lab
 * shipped with.
 *
 * PENDING has a token of its own rather than reusing a border colour: the
 * minimap draws these over the panel and under a translucent mask, so a
 * value that reads correctly at full size disappears at 150 pixels wide.
 */
const MINIMAP_COLORS: Record<NodeRunStatus, string> = {
  PENDING: 'var(--color-state-pending)',
  QUEUED: 'var(--color-state-queued)',
  RESERVED: 'var(--color-state-queued)',
  RUNNING: 'var(--color-state-running)',
  WAITING: 'var(--color-state-waiting)',
  COMPLETED: 'var(--color-state-completed)',
  FAILED: 'var(--color-state-failed)',
  CANCELLED: 'var(--color-state-cancelled)',
  SKIPPED: 'var(--color-text-faint)',
};

/**
 * The workflow editor.
 *
 * Read-only mode is the same component with the palette and inspector hidden
 * and run state layered on — so a run is debugged on exactly the picture that
 * was built, not a separate rendering that could disagree with it.
 */
export function WorkflowCanvas(props: CanvasProps) {
  return (
    <ReactFlowProvider>
      <Canvas {...props} />
    </ReactFlowProvider>
  );
}

interface CanvasProps {
  history: GraphHistory;
  tools: ToolDto[];
  problems: GraphProblem[];
  /** Present when showing a run rather than editing. */
  nodeRuns?: NodeRunDto[];
  readOnly?: boolean;
  onTestNode?: (nodeId: string) => void;
  /** Saves, then runs the node's whole branch as a WorkflowRun. */
  onRunBranch?: (nodeId: string) => void;
  testingNodeId?: string | null;
  /**
   * The result of the last node test, shown in place of the output dock.
   *
   * A test is an ordinary job, so all this needs is its id — the panel reads
   * everything else from the job itself.
   */
  test?: { jobId: string; nodeId: string; unresolved: readonly UnresolvedBinding[] } | null;
  onCloseTest?: () => void;
  /** Needed by the output dock to fetch a node's last real output. */
  workflowId?: string;
  /**
   * Fires whenever the canvas selection changes — a node clicked, or the pane
   * clicked to clear it. Read-only views have no inspector to show the
   * selection in, so this is how a parent (the run page's node table and
   * detail panel) stays in sync with what was clicked on the diagram itself.
   */
  onNodeSelect?: (nodeId: string | null) => void;
}

function Canvas({
  history,
  tools,
  problems,
  nodeRuns,
  readOnly = false,
  onTestNode,
  onRunBranch,
  testingNodeId,
  test,
  onCloseTest,
  workflowId,
  onNodeSelect,
}: CanvasProps) {
  const { graph, commit } = history;
  const [selectedId, setSelectedId] = useState<string | null>(null);
  /** Which connection's condition is being edited, if any. */
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  /** Which upstream node the output dock is showing, and for which field. */
  const [dock, setDock] = useState<DockTarget | null>(null);
  /** Shape hash per upstream node, filled in as the dock loads each one. */
  const [fingerprints, setFingerprints] = useState<Record<string, string | null>>({});
  const wrapper = useRef<HTMLDivElement>(null);
  const { screenToFlowPosition, fitView } = useReactFlow();
  const { theme } = useTheme();

  const toolsById = useMemo(() => new Map(tools.map((tool) => [tool.id, tool])), [tools]);
  const runStates = useMemo(
    () => (nodeRuns ? new Map(nodeRuns.map((run) => [run.nodeId, run])) : undefined),
    [nodeRuns],
  );

  const problemsByNode = useMemo(() => {
    const byNode = new Map<string, string[]>();
    for (const problem of problems) {
      if (!problem.nodeId) continue;
      byNode.set(problem.nodeId, [...(byNode.get(problem.nodeId) ?? []), problem.message]);
    }
    return byNode;
  }, [problems]);

  const derivedNodes = useMemo(
    () => toFlowNodes(graph, toolsById, runStates, problemsByNode),
    [graph, toolsById, runStates, problemsByNode],
  );
  const edges = useMemo(() => toFlowEdges(graph, runStates), [graph, runStates]);

  /**
   * React Flow renders from its own node array, not straight from the graph.
   *
   * Writing every drag frame back into the graph rebuilds this array with fresh
   * object identities sixty times a second, which re-renders every node and
   * fights React Flow's internal drag state — the flicker. Instead the drag
   * mutates only this array, and the final position is committed to the graph
   * once, on drag stop.
   */
  const [nodes, setNodes] = useState<ToolFlowNode[]>(derivedNodes);

  // Re-seed whenever the graph or the run data actually changes. A drag no
  // longer changes either, so this cannot fire mid-drag and yank a node back.
  useEffect(() => setNodes(derivedNodes), [derivedNodes]);

  const selected = graph.nodes.find((node) => node.id === selectedId) ?? null;
  const selectedEdge = graph.edges.find((edge) => edge.id === selectedEdgeId) ?? null;

  /**
   * Every change is applied to the local array first, so React Flow keeps its
   * own node identities while a drag is in flight. Only a removal reaches the
   * graph here; positions are committed on drag stop.
   *
   * Applied in read-only mode too, and deliberately: React Flow reports each
   * node's measured size through this same channel, and the minimap only draws
   * nodes it has measured. Skipping it left the run view's minimap empty.
   * Read-only means changes never reach the *graph*, not that the canvas stops
   * measuring itself.
   */
  const onNodesChange = useCallback(
    (changes: NodeChange<ToolFlowNode>[]) => {
      setNodes((current) => applyNodeChanges(changes, current));
      if (readOnly) return;

      const removals = changes.filter((change) => change.type === 'remove');
      if (removals.length === 0) return;

      const removed = new Set(removals.map((change) => change.id));
      commit((previous) => ({
        ...previous,
        nodes: previous.nodes.filter((node) => !removed.has(node.id)),
        edges: previous.edges.filter(
          (edge) => !removed.has(edge.source) && !removed.has(edge.target),
        ),
      }));
      setSelectedId((current) => (current && removed.has(current) ? null : current));
    },
    [commit, readOnly],
  );

  /**
   * One history entry per drag, not one per pixel.
   *
   * Committing continuously would make undo useless — it would step back
   * through every intermediate position rather than the move you actually made.
   * Multi-select drags land here once with every moved node.
   */
  const onNodeDragStop = useCallback<OnNodeDrag<ToolFlowNode>>(
    (_event, node, dragged) => {
      if (readOnly) return;

      // React Flow hands us exactly the nodes that moved, which is both cheaper
      // than diffing the whole array and — more importantly — avoids reading
      // node state from inside a state updater, which would queue an update to
      // the parent while this component is still rendering.
      const moved = dragged.length > 0 ? dragged : [node];

      commit((previous) => ({
        ...previous,
        nodes: previous.nodes.map((entry) => {
          const match = moved.find((candidate) => candidate.id === entry.id);
          return match ? { ...entry, position: match.position } : entry;
        }),
      }));
    },
    [commit, readOnly],
  );

  const onEdgesChange = useCallback(
    (changes: EdgeChange<Edge>[]) => {
      if (readOnly) return;
      const removed = new Set(
        changes.filter((change) => change.type === 'remove').map((change) => change.id),
      );
      if (removed.size === 0) return;

      commit((previous) => ({
        ...previous,
        edges: previous.edges.filter((edge) => !removed.has(edge.id)),
      }));
    },
    [commit, readOnly],
  );

  const onConnect = useCallback(
    (connection: Connection) => {
      if (readOnly || !connection.source || !connection.target) return;
      commit((previous) => {
        const next = addEdge(
          { ...connection, id: `${connection.source}-${connection.target}` },
          toFlowEdges(previous),
        );
        return {
          ...previous,
          edges: next.map((edge) => ({
            id: edge.id,
            source: edge.source,
            target: edge.target,
          })),
        };
      });
    },
    [commit, readOnly],
  );

  const addTool = useCallback(
    (tool: ToolDto, position?: { x: number; y: number }) => {
      commit((previous) => {
        const placed = position ?? nextFreeSlot(previous);
        return { ...previous, nodes: [...previous.nodes, createNode(previous, tool, placed)] };
      });
    },
    [commit],
  );

  const duplicateSelected = useCallback(() => {
    if (!selected) return;
    const tool = toolsById.get(selected.toolId);
    if (!tool) return;

    commit((previous) => {
      const copy = createNode(previous, tool, {
        x: selected.position.x + 40,
        y: selected.position.y + 40,
      });
      // Inputs come along; edges do not, because a duplicate's bindings would
      // otherwise silently reference nodes it is not connected to.
      return {
        ...previous,
        nodes: [...previous.nodes, { ...copy, label: selected.label, inputs: selected.inputs }],
      };
    });
  }, [selected, toolsById, commit]);

  const deleteSelected = useCallback(() => {
    if (!selected) return;
    commit((previous) => ({
      ...previous,
      nodes: previous.nodes.filter((node) => node.id !== selected.id),
      edges: previous.edges.filter(
        (edge) => edge.source !== selected.id && edge.target !== selected.id,
      ),
    }));
    setSelectedId(null);
  }, [selected, commit]);

  /**
   * Tidy layout: the same layered layout the templates open with — columns by
   * depth, parallel branches on their own rows, decision branches below the
   * happy path. One history entry, so it is one undo.
   */
  const tidy = useCallback(() => {
    commit((previous) => {
      const positions = layoutGraph(
        previous.nodes.map((node) => node.id),
        previous.edges,
      );
      return {
        ...previous,
        nodes: previous.nodes.map((node) => ({
          ...node,
          position: positions.get(node.id) ?? node.position,
        })),
      };
    });
    // After React Flow has taken the new positions.
    window.setTimeout(() => void fitView({ padding: 0.25, maxZoom: 1, duration: 300 }), 50);
  }, [commit, fitView]);

  // Undo/redo. Ignored while typing, so ctrl+Z in the label field behaves the
  // way it does in every other text input.
  useEffect(() => {
    if (readOnly) return;

    const onKeyDown = (event: KeyboardEvent): void => {
      const target = event.target as HTMLElement | null;
      if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;
      if (!(event.metaKey || event.ctrlKey)) return;

      if (event.key === 'z' && !event.shiftKey) {
        event.preventDefault();
        history.undo();
      } else if (event.key === 'z' || event.key === 'y') {
        event.preventDefault();
        history.redo();
      } else if (event.key === 'd') {
        event.preventDefault();
        duplicateSelected();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [history, duplicateSelected, readOnly]);

  // h-full, not just flex-1: React Flow measures its container, and a parent
  // that is not itself a flex box would leave this at auto height — which
  // renders a canvas of zero pixels and looks exactly like a broken page.
  return (
    // A column, so the dock sits beneath the rails rather than beside them.
    // React Flow measures its container, so every ancestor down to the canvas
    // has to stay a bounded flex box or it renders zero pixels.
    <div className="flex h-full min-h-0 flex-1 flex-col">
      <div className="flex min-h-0 flex-1">
        {readOnly ? null : <NodePalette tools={tools} onAdd={(tool) => addTool(tool)} />}

        <div ref={wrapper} className="relative min-w-0 flex-1">
          <ReactFlow<ToolFlowNode, Edge>
            nodes={nodes}
            edges={edges}
            onEdgeClick={(_event, edge) => {
              if (readOnly) return;
              setSelectedEdgeId(edge.id);
              setSelectedId(null);
            }}
            nodeTypes={NODE_TYPES}
            edgeTypes={EDGE_TYPES}
            onNodesChange={onNodesChange}
            onNodeDragStop={onNodeDragStop}
            onEdgesChange={onEdgesChange}
            onConnect={onConnect}
            onNodeClick={(_event, node) => {
              setSelectedId(node.id);
              onNodeSelect?.(node.id);
            }}
            onPaneClick={() => {
              setSelectedId(null);
              onNodeSelect?.(null);
            }}
            onDragOver={(event) => {
              event.preventDefault();
              event.dataTransfer.dropEffect = 'copy';
            }}
            onDrop={(event) => {
              event.preventDefault();
              const toolId = event.dataTransfer.getData('application/homelab-tool');
              const tool = toolsById.get(toolId);
              if (!tool) return;
              addTool(tool, screenToFlowPosition({ x: event.clientX, y: event.clientY }));
            }}
            nodesDraggable={!readOnly}
            nodesConnectable={!readOnly}
            elementsSelectable
            multiSelectionKeyCode="Shift"
            deleteKeyCode={readOnly ? null : ['Backspace', 'Delete']}
            fitView
            fitViewOptions={{ padding: 0.25, maxZoom: 1 }}
            proOptions={{ hideAttribution: false }}
            /*
             * Picks React Flow's own defaults for anything `globals.css` does
             * not name. Not a constant: on a light theme the dark defaults put
             * near-black edges and a #141414 ground under the graph.
             */
            colorMode={theme.scheme}
          >
            {/* Ground and dots come from --xy-* in globals.css, which a class
                on this element cannot override — see the note there. */}
            <Background variant={BackgroundVariant.Dots} gap={18} size={1} />
            {!readOnly && graph.nodes.length > 1 ? (
              <Panel position="top-right">
                <button
                  type="button"
                  onClick={tidy}
                  title="Arrange the nodes by how they connect"
                  className="flex items-center gap-1.5 rounded-xl border border-line-bright/50 bg-panel px-2.5 py-1.5 text-[11px] text-text-dim shadow transition-colors hover:border-signal hover:text-text"
                >
                  <LayoutGrid size={12} strokeWidth={1.75} />
                  Tidy layout
                </button>
              </Panel>
            ) : null}
            <Controls showInteractive={false} />
            <MiniMap
              pannable
              zoomable
              ariaLabel="Workflow minimap"
              /*
               * Tokens, not literals. React Flow puts these into the rect's
               * `style.fill`, where a custom property resolves like anywhere
               * else — verified in a browser, against an earlier note here
               * that claimed the opposite. Its own ground and mask come from
               * the --xy-* block in globals.css.
               */
              className="!border !border-line"
              nodeColor={(node) => minimapColor((node as ToolFlowNode).data.status)}
              nodeStrokeColor={(node) => minimapColor((node as ToolFlowNode).data.status)}
              nodeStrokeWidth={3}
              nodeBorderRadius={2}
              style={{ width: 168, height: 112 }}
            />
          </ReactFlow>

          {graph.nodes.length === 0 ? (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
              <div className="text-center">
                <p className="text-sm text-text-dim">This workflow is empty.</p>
                <p className="mt-1 text-xs text-text-faint">
                  {readOnly
                    ? 'Nothing ran in this version.'
                    : 'Pick a tool from the left to add your first node.'}
                </p>
              </div>
            </div>
          ) : null}
        </div>

        {!readOnly && selectedEdge ? (
          <EdgeInspector
            edge={selectedEdge}
            sourceTool={toolsById.get(
              graph.nodes.find((node) => node.id === selectedEdge.source)?.toolId ?? '',
            )}
            sourceLabel={
              graph.nodes.find((node) => node.id === selectedEdge.source)?.label ??
              selectedEdge.source
            }
            onClose={() => setSelectedEdgeId(null)}
            onChange={(next) =>
              commit((previous) => ({
                ...previous,
                edges: previous.edges.map((edge) => (edge.id === next.id ? next : edge)),
              }))
            }
          />
        ) : null}

        {!readOnly && !selectedEdge && selected ? (
          <NodeInspector
            node={selected}
            tool={toolsById.get(selected.toolId)}
            upstream={upstreamOptions(graph, selected.id, toolsById)}
            problems={problemsByNode.get(selected.id) ?? []}
            testing={testingNodeId === selected.id}
            onChange={(next) =>
              commit((previous) => ({
                ...previous,
                nodes: previous.nodes.map((node) => (node.id === next.id ? next : node)),
              }))
            }
            onDelete={deleteSelected}
            onDuplicate={duplicateSelected}
            onTestNode={() => onTestNode?.(selected.id)}
            onRunBranch={() => onRunBranch?.(selected.id)}
            fingerprints={fingerprints}
            onInspect={workflowId ? (nodeId, field) => setDock({ nodeId, field }) : undefined}
          />
        ) : null}
      </div>

      {/* The test result takes the dock's slot: they answer different
          questions — "what did this node just produce" versus "what can I bind
          to" — and stacking both would leave the canvas a sliver. */}
      {!readOnly && test ? (
        <NodeTestPanel
          jobId={test.jobId}
          nodeLabel={
            graph.nodes.find((node) => node.id === test.nodeId)?.label ?? test.nodeId
          }
          unresolved={test.unresolved}
          onClose={() => onCloseTest?.()}
          onRetest={() => onTestNode?.(test.nodeId)}
        />
      ) : null}

      {!readOnly && !test && workflowId && dock && selected ? (
        <BottomDock
          workflowId={workflowId}
          target={dock}
          nodes={graph.nodes}
          running={testingNodeId === dock.nodeId}
          selectedPath={
            selected.inputs[dock.field]?.kind === 'binding'
              ? (selected.inputs[dock.field] as { path: string }).path
              : null
          }
          onClose={() => setDock(null)}
          onRunNode={(nodeId) => onTestNode?.(nodeId)}
          onPick={(path, fingerprint) => {
            // Writes a structured binding, never a template string. The
            // fingerprint records the shape it was picked from, so a later
            // change to that shape can be flagged rather than silently
            // resolving to undefined at the next run.
            setFingerprints((previous) => ({ ...previous, [dock.nodeId]: fingerprint }));
            commit((previous) => ({
              ...previous,
              nodes: previous.nodes.map((node) =>
                node.id === selected.id
                  ? {
                      ...node,
                      inputs: {
                        ...node.inputs,
                        [dock.field]: {
                          kind: 'binding' as const,
                          fromNode: dock.nodeId,
                          path,
                          ...(fingerprint ? { sampleFingerprint: fingerprint } : {}),
                        },
                      },
                    }
                  : node,
              ),
            }));
          }}
        />
      ) : null}
    </div>
  );
}

function minimapColor(status: NodeRunStatus | undefined): string {
  return MINIMAP_COLORS[status ?? 'PENDING'];
}

/** Places a new node to the right of what is already there, roughly in a row. */
function nextFreeSlot(graph: WorkflowGraph): { x: number; y: number } {
  if (graph.nodes.length === 0) return { x: 80, y: 120 };
  const rightmost = graph.nodes.reduce((furthest, node) =>
    node.position.x > furthest.position.x ? node : furthest,
  );
  return { x: rightmost.position.x + 280, y: rightmost.position.y };
}
