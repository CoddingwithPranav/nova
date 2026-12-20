import type {
  NodeInputBinding,
  NodeRunStatus,
  WorkflowEdge,
  WorkflowGraph,
  WorkflowNode,
  WorkflowRunStatus,
} from '@homelab/shared';
import { indexGraph, type GraphIndex } from './graph.js';
// The same "node id → what it produced" map bindings resolve against. One
// concept, so a conditional edge and a binding cannot disagree about what a
// node produced.
import type { NodeOutputs } from './resolve.js';

/**
 * Scheduling decisions for a run in progress.
 *
 * The orchestrator supplies the current node states and receives back what
 * should happen next. Keeping that a pure function is what makes the parallel
 * and failure semantics testable without a worker
 * (docs/workflow-engine.md).
 */

export type NodeStates = Readonly<Record<string, NodeRunStatus>>;


/**
 * Whether an edge carries the run, given what its source produced.
 *
 * An edge with no `when` is unconditional — the shape every edge had before
 * conditions existed, which is what makes this backward compatible.
 *
 * A conditional edge reads `decision` off the source's output. A source that
 * produced no decision at all satisfies no condition: a branch is taken
 * because something chose it, never by default, or a rejected approval would
 * publish.
 */
export function edgeIsLive(edge: WorkflowEdge, outputs: NodeOutputs): boolean {
  if (!edge.when || edge.when.length === 0) return true;

  const output = outputs[edge.source];
  if (output === null || typeof output !== 'object') return false;

  const decision = (output as { decision?: unknown }).decision;
  return typeof decision === 'string' && edge.when.includes(decision);
}

const TERMINAL: readonly NodeRunStatus[] = ['COMPLETED', 'FAILED', 'CANCELLED', 'SKIPPED'];
const UNSUCCESSFUL: readonly NodeRunStatus[] = ['FAILED', 'CANCELLED'];

export function isTerminal(status: NodeRunStatus): boolean {
  return TERMINAL.includes(status);
}

/**
 * Nodes whose every predecessor has COMPLETED and which have not started.
 *
 * Returning a *set* rather than the next node is the whole of §8's parallel
 * support: a diamond's two middle branches both come back from one call, and
 * the caller enqueues both. Concurrency is then the scheduler's business, not
 * the graph's.
 */
export function readyNodes(
  graph: WorkflowGraph,
  states: NodeStates,
  outputs: NodeOutputs = {},
): WorkflowNode[] {
  return graph.nodes.filter((node) => {
    // WAITING is excluded here for free, by not being PENDING: a node parked on
    // an approval has already started as far as the graph is concerned, and
    // must not be started a second time when the orchestrator advances again.
    if ((states[node.id] ?? 'PENDING') !== 'PENDING') return false;

    const inbound = graph.edges.filter((edge) => edge.target === node.id);
    if (inbound.length === 0) return true;

    // Every predecessor must have settled before the branch is known — a
    // conditional edge cannot be judged live or dead until its source has
    // produced a decision.
    if (!inbound.every((edge) => isTerminal(states[edge.source] ?? 'PENDING'))) return false;

    const live = inbound.filter(
      (edge) => states[edge.source] === 'COMPLETED' && edgeIsLive(edge, outputs),
    );
    // At least one live edge, and nothing upstream of it broken. `some` rather
    // than `every` is what makes a branch a branch: the sibling edges of a
    // taken branch are dead by construction, and waiting for them would park
    // the run forever.
    return live.length > 0;
  });
}

/**
 * Nodes that can never run because every route to them is dead.
 *
 * The other half of branching. When an approval is rejected, the publish node's
 * only inbound edge is dead — so it is SKIPPED, which is the state that already
 * means "this will never run" and already folds into a COMPLETED run. Without
 * this the run would sit RUNNING forever with a PENDING node nothing can start.
 *
 * Applied transitively: everything downstream of a skipped node is skipped too,
 * unless it has a live route of its own from elsewhere in the graph.
 */
export function unreachableNodes(
  graph: WorkflowGraph,
  states: NodeStates,
  outputs: NodeOutputs = {},
): string[] {
  const dead = new Set<string>();

  // Repeat to a fixed point: skipping a node can strand its successors, and
  // the graph is a DAG so this terminates in at most one pass per node.
  for (let pass = 0; pass < graph.nodes.length; pass += 1) {
    let changed = false;

    for (const node of graph.nodes) {
      if (dead.has(node.id)) continue;
      const status = states[node.id] ?? 'PENDING';
      if (status !== 'PENDING') continue;

      const inbound = graph.edges.filter((edge) => edge.target === node.id);
      if (inbound.length === 0) continue;

      // A route is still open while its source has not settled — nothing can
      // be declared unreachable until every way in has been decided.
      const undecided = inbound.some(
        (edge) => !dead.has(edge.source) && !isTerminal(states[edge.source] ?? 'PENDING'),
      );
      if (undecided) continue;

      const reachable = inbound.some(
        (edge) =>
          !dead.has(edge.source) &&
          states[edge.source] === 'COMPLETED' &&
          edgeIsLive(edge, outputs),
      );
      if (!reachable) {
        dead.add(node.id);
        changed = true;
      }
    }

    if (!changed) break;
  }

  return [...dead];
}

/**
 * Whether the run is parked on somebody.
 *
 * Distinct from RUNNING in the fold below, because "waiting for a person" and
 * "working" want completely different things said and shown: one is a queue
 * an operator can act on, the other is progress they should leave alone.
 */
export function waitingNodes(graph: WorkflowGraph, states: NodeStates): string[] {
  return graph.nodes.map((node) => node.id).filter((id) => states[id] === 'WAITING');
}

/**
 * Nodes that will never run because something they depend on has failed.
 *
 * The failed node's *descendants* — transitively, through any path — and
 * nothing else. A branch with no route through the failure keeps running:
 * a Flow clip that fails must not throw away the two-minute music track
 * generating beside it, because that track is exactly what a "retry failed
 * nodes" needs to still have (docs/adr/0022). The run still ends FAILED, so
 * partial success is never mistaken for success — but it ends with every
 * salvageable output stored.
 *
 * Marking them SKIPPED rather than FAILED keeps the distinction the operator
 * actually needs: one node broke, the rest were collateral. WAITING is
 * included alongside PENDING: an approval downstream of a failure is a
 * decision nobody can act on any more.
 */
export function skippedNodes(graph: WorkflowGraph, states: NodeStates): string[] {
  const doomed = new Set(
    graph.nodes
      .map((node) => node.id)
      .filter((id) => UNSUCCESSFUL.includes(states[id] ?? 'PENDING')),
  );
  if (doomed.size === 0) return [];

  const collateral = new Set<string>();
  // To a fixed point: skipping a node dooms its own successors. A DAG, so at
  // most one pass per node.
  for (let pass = 0; pass < graph.nodes.length; pass += 1) {
    let changed = false;
    for (const edge of graph.edges) {
      if (!doomed.has(edge.source) && !collateral.has(edge.source)) continue;
      if (collateral.has(edge.target)) continue;
      const status = states[edge.target] ?? 'PENDING';
      if (status !== 'PENDING' && status !== 'WAITING') continue;
      collateral.add(edge.target);
      changed = true;
    }
    if (!changed) break;
  }
  return graph.nodes.map((node) => node.id).filter((id) => collateral.has(id));
}

/**
 * Widens a retry's reset set to the nodes whose files are gone.
 *
 * A failed run's files sit in the Bin for a day and are then deleted; a
 * *Retry failed nodes* after that would bind a reset node to a file that no
 * longer exists and fail on arrival. So the producers whose outputs are
 * missing are re-run too — and everything downstream of them, whatever its
 * state, because a node that consumed the old file has an output built on
 * it. Returns the widened set in graph order.
 */
export function withMissingProducers(
  graph: WorkflowGraph,
  reset: readonly string[],
  missingOutputs: ReadonlySet<string>,
): string[] {
  const set = new Set(reset);
  for (const id of missingOutputs) set.add(id);
  for (let pass = 0; pass < graph.nodes.length; pass += 1) {
    let changed = false;
    for (const edge of graph.edges) {
      if (!set.has(edge.source) || set.has(edge.target)) continue;
      // Only what a missing producer reaches: a branch that never touched a
      // deleted file keeps its output, as ADR 0022 intends.
      if (!missingOutputs.has(edge.source) && !reachesFrom(graph, missingOutputs, edge.source)) continue;
      set.add(edge.target);
      changed = true;
    }
    if (!changed) break;
  }
  return graph.nodes.map((node) => node.id).filter((id) => set.has(id));
}

function reachesFrom(graph: WorkflowGraph, roots: ReadonlySet<string>, target: string): boolean {
  const seen = new Set<string>();
  const stack = [...roots];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current === target) return true;
    if (seen.has(current)) continue;
    seen.add(current);
    for (const edge of graph.edges) if (edge.source === current) stack.push(edge.target);
  }
  return false;
}

/**
 * The chain a refused source image came down: the nearest upstream node
 * that *generated* it, every node between, and the refused node itself —
 * in graph order, so the first entry is what to render again.
 *
 * A video generator refusing an image-to-video request is refusing the
 * *frame*, not the words — a scene's last frame that came out resembling
 * somebody else's character, and every scene animated from it after. So
 * the recovery is upstream: the input named `image` is followed back
 * through file-shaped bindings (`image`, `files`, `video`, `input` — a
 * frame extraction, a crop) until a node the caller calls a generator, and
 * that scene is rendered once more with an originality instruction
 * (docs/adr/0030). Null when the refused node takes no bound image, or the
 * walk reaches a root that is not a generator (an uploaded picture: nothing
 * to regenerate).
 */
export function frameSourceOf(
  graph: WorkflowGraph,
  nodeId: string,
  isGenerator: (toolId: string) => boolean,
): string[] | null {
  const byId = new Map(graph.nodes.map((node) => [node.id, node] as const));
  const node = byId.get(nodeId);
  if (!node) return null;

  const source = boundNodeOf(node.inputs['image']);
  if (!source) return null;

  const chain = [nodeId];
  let current = source;
  for (let hops = 0; hops < graph.nodes.length; hops += 1) {
    const upstream = byId.get(current);
    if (!upstream || chain.includes(current)) return null;
    chain.unshift(current);
    if (isGenerator(upstream.toolId)) return chain;
    const next = FILE_INPUTS.map((name) => boundNodeOf(upstream.inputs[name])).find((id): id is string => id !== null);
    if (!next) return null;
    current = next;
  }
  return null;
}

/**
 * The node that *describes* the character the generator drew — one hop
 * further back than `frameSourceOf` stops.
 *
 * `frameSourceOf` ends at the first generator because for an originality
 * refusal that is the whole fix: redraw the scene around a character that is
 * fine. A **safety** refusal is the opposite — the character is what was
 * refused, and on nova redrawing the frame from the same character sheet was
 * refused again in 2m36s. So that case walks on, through the generator's own
 * file-shaped inputs, to the node the caller recognises as the sheet, and
 * resets it too; it redraws and its version goes up (ADR 0035).
 *
 * Null when there is no such node — a frame drawn from a prompt alone, or
 * from an uploaded picture — in which case rung 1 is the frame by itself,
 * exactly as before.
 */
export function characterSourceOf(
  graph: WorkflowGraph,
  generatorNodeId: string,
  isCharacterSheet: (toolId: string) => boolean,
): string | null {
  const byId = new Map(graph.nodes.map((node) => [node.id, node] as const));
  const seen = new Set<string>([generatorNodeId]);
  let current: string | null = generatorNodeId;
  for (let hops = 0; hops < graph.nodes.length && current !== null; hops += 1) {
    const node = byId.get(current);
    if (!node) return null;
    const next = FILE_INPUTS.map((name) => boundNodeOf(node.inputs[name])).find((id): id is string => id !== null) ?? null;
    if (next === null || seen.has(next)) return null;
    seen.add(next);
    const upstream = byId.get(next);
    if (!upstream) return null;
    if (isCharacterSheet(upstream.toolId)) return next;
    current = next;
  }
  return null;
}

/** The input names a file travels through on its way between nodes. */
const FILE_INPUTS = ['image', 'files', 'video', 'input', 'file'] as const;

function boundNodeOf(binding: NodeInputBinding | undefined): string | null {
  if (!binding) return null;
  if (binding.kind === 'binding') return binding.fromNode;
  if (binding.kind === 'list') {
    const first = binding.items.find((item) => item.kind === 'binding');
    return first && first.kind === 'binding' ? first.fromNode : null;
  }
  return null;
}

/**
 * The nodes a "retry failed nodes" puts back to PENDING: every failed or
 * cancelled node, and every SKIPPED node downstream of one — the collateral
 * `skippedNodes` produced. A SKIPPED node that is *only* the branch not taken
 * is left alone; one that is both is reset and re-skipped by the next advance
 * if its routes are still dead, which is the safe direction to be wrong in.
 *
 * COMPLETED nodes keep their outputs, and that is the point: the retry starts
 * from what already exists rather than from the beginning.
 */
export function retryableNodes(graph: WorkflowGraph, states: NodeStates): string[] {
  const reset = new Set(
    graph.nodes
      .map((node) => node.id)
      .filter((id) => UNSUCCESSFUL.includes(states[id] ?? 'PENDING')),
  );
  if (reset.size === 0) return [];

  for (let pass = 0; pass < graph.nodes.length; pass += 1) {
    let changed = false;
    for (const edge of graph.edges) {
      if (!reset.has(edge.source) || reset.has(edge.target)) continue;
      if ((states[edge.target] ?? 'PENDING') !== 'SKIPPED') continue;
      reset.add(edge.target);
      changed = true;
    }
    if (!changed) break;
  }
  return graph.nodes.map((node) => node.id).filter((id) => reset.has(id));
}

/**
 * The run's status folded from its nodes.
 *
 * A run is COMPLETED only when every node reached a terminal state and none
 * failed; a single failure fails the run even though other branches may have
 * succeeded, because partial success is still a broken automation
 * (§8, "partial completion"). It folds to FAILED only once nothing is still
 * running: the independent branches finish first, so their outputs exist for
 * the retry (docs/adr/0022).
 */
export function foldRunStatus(graph: WorkflowGraph, states: NodeStates): WorkflowRunStatus {
  if (graph.nodes.length === 0) return 'COMPLETED';

  const all = graph.nodes.map((node) => states[node.id] ?? 'PENDING');
  const settled = all.every((status) => isTerminal(status));
  if (!settled) return 'RUNNING';

  if (all.includes('FAILED')) return 'FAILED';
  if (all.includes('CANCELLED')) return 'CANCELLED';
  return 'COMPLETED';
}

export interface AdvancePlan {
  /** Nodes to create jobs for now. */
  start: WorkflowNode[];
  /**
   * Nodes to mark SKIPPED — either because an upstream node failed, or because
   * every route to them is a branch that was not taken.
   */
  skip: string[];
  /** What the run's status becomes once `start` and `skip` are applied. */
  runStatus: WorkflowRunStatus;
}

/**
 * One orchestration step. Idempotent by construction: it reads only the
 * current states, so replaying it after a duplicate queue message produces an
 * empty plan rather than a second execution.
 */
export function planAdvance(
  graph: WorkflowGraph,
  states: NodeStates,
  outputs: NodeOutputs = {},
): AdvancePlan {
  const failedSkip = skippedNodes(graph, states);

  // Fold against the states *after* skipping, otherwise a run whose only
  // remaining nodes are doomed would look like it is still running.
  const projected: Record<string, NodeRunStatus> = { ...states };
  for (const id of failedSkip) projected[id] = 'SKIPPED';

  // The branch not taken. Distinct from the failure skip above: a rejected
  // approval is a *decision*, not a fault, and a run it ends with nothing
  // else wrong is COMPLETED rather than FAILED. Computed even while another
  // branch has failed, so a decision on a surviving branch still settles.
  const unreachable = unreachableNodes(graph, projected, outputs).filter(
    (id) => !failedSkip.includes(id),
  );
  for (const id of unreachable) projected[id] = 'SKIPPED';

  // A failure does not stop the branches it did not touch. `readyNodes` only
  // starts a node whose live routes are all COMPLETED, and `skippedNodes`
  // has already taken every descendant of the failure out of the running —
  // so what starts here is exactly the work a retry would otherwise repeat.
  const start = readyNodes(graph, projected, outputs);

  for (const node of start) projected[node.id] = 'QUEUED';

  return {
    start,
    skip: [...failedSkip, ...unreachable],
    runStatus: foldRunStatus(graph, projected),
  };
}

/**
 * Restricts a graph to one node and everything it depends on.
 *
 * This is what "test a single node" and "run from here" execute: the same
 * engine on a smaller graph, rather than a second code path that could
 * disagree with the real one (§7).
 */
export function subgraphFor(graph: WorkflowGraph, nodeId: string): WorkflowGraph {
  const index: GraphIndex = indexGraph(graph);
  if (!index.nodesById.has(nodeId)) return { ...graph, nodes: [], edges: [] };

  const keep = new Set<string>([nodeId]);
  const stack = [nodeId];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) break;
    for (const pred of index.predecessors.get(current) ?? []) {
      if (keep.has(pred)) continue;
      keep.add(pred);
      stack.push(pred);
    }
  }

  return {
    version: graph.version,
    nodes: graph.nodes.filter((node) => keep.has(node.id)),
    edges: graph.edges.filter((edge) => keep.has(edge.source) && keep.has(edge.target)),
  };
}
