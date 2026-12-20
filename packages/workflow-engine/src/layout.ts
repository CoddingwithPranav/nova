/**
 * A layered layout for a workflow graph — pure, and the only one the lab has.
 *
 * Used by the templates, so a graph that branches and rejoins opens looking
 * like one, and by the editor's *Tidy layout*. Nodes go in columns by their
 * longest-path depth from a root, so every edge points right; within a column
 * they are ordered by the average position of their parents (the barycenter
 * heuristic), which is what keeps a fan-out and its fan-in from crossing, and
 * spread evenly around the centre line.
 *
 * Two small rules on top, both about how these graphs are actually read:
 * conditional edges — a review's "changes requested" branch — sort *below*
 * the unconditional ones, so the happy path stays on top; and a node with no
 * edges at all is parked after the last column rather than lost at the origin.
 */

export interface LayoutEdge {
  source: string;
  target: string;
  /** Present on a decision-routed edge. Such branches sort below. */
  when?: string[] | undefined;
}

export interface Position {
  x: number;
  y: number;
}

export const LAYOUT = {
  /** Column pitch. A node is ~240 wide; this leaves room for the edge to read. */
  columnGap: 340,
  /** Row pitch. A node is ~120 tall with its ports and label. */
  rowGap: 190,
} as const;

export function layoutGraph(nodeIds: readonly string[], edges: readonly LayoutEdge[]): Map<string, Position> {
  const ids = [...nodeIds];
  const known = new Set(ids);
  const live = edges.filter((edge) => known.has(edge.source) && known.has(edge.target) && edge.source !== edge.target);

  const parents = new Map<string, LayoutEdge[]>();
  const children = new Map<string, string[]>();
  for (const id of ids) {
    parents.set(id, []);
    children.set(id, []);
  }
  for (const edge of live) {
    parents.get(edge.target)!.push(edge);
    children.get(edge.source)!.push(edge.target);
  }

  // Longest path from any root, by Kahn's algorithm. A cycle (which
  // validateGraph refuses anyway) leaves its members at the depth reached.
  const depth = new Map<string, number>();
  const indegree = new Map(ids.map((id) => [id, parents.get(id)!.length] as const));
  const queue = ids.filter((id) => indegree.get(id) === 0);
  for (const id of queue) depth.set(id, 0);
  while (queue.length > 0) {
    const id = queue.shift()!;
    for (const child of children.get(id)!) {
      depth.set(child, Math.max(depth.get(child) ?? 0, depth.get(id)! + 1));
      indegree.set(child, indegree.get(child)! - 1);
      if (indegree.get(child) === 0) queue.push(child);
    }
  }
  for (const id of ids) if (!depth.has(id)) depth.set(id, 0);

  const connected = ids.filter((id) => parents.get(id)!.length > 0 || children.get(id)!.length > 0);
  const lonely = ids.filter((id) => !connected.includes(id));

  const columns = new Map<number, string[]>();
  for (const id of connected) {
    const column = depth.get(id)!;
    columns.set(column, [...(columns.get(column) ?? []), id]);
  }

  // The spine: the longest path through the graph, held on the centre line.
  // A content template is one long chain with side branches — the idea's
  // thumbnail, a publisher fan — and centring every column on its own let
  // the chain wiggle up and down around each branch. With the spine level,
  // a side branch sits above or below it and the canvas's edge routing
  // (`routing.ts`) has clear lanes on either side.
  const spine = new Set(pickSpine(connected, depth, parents, children, ids));

  const positions = new Map<string, Position>();
  const row = new Map<string, number>();
  const columnIndexes = [...columns.keys()].sort((a, b) => a - b);

  for (const column of columnIndexes) {
    const members = columns.get(column)!;
    // Where a node would like to sit: level with its parents on average; a
    // root keeps its declared order. A branch reached only by a decision —
    // a review's "changes requested" — leans below the happy path.
    const desired = (id: string) => {
      const from = parents.get(id)!;
      if (from.length === 0) return 0;
      const conditional = from.every((edge) => edge.when && edge.when.length > 0) ? 0.5 : 0;
      return from.reduce((sum, edge) => sum + (row.get(edge.source) ?? 0), 0) / from.length + conditional;
    };
    const byDesire = [...members].sort((a, b) => desired(a) - desired(b) || ids.indexOf(a) - ids.indexOf(b));
    const anchor = members.find((id) => spine.has(id));

    if (anchor) {
      // The spine on 0; everything else on the nearest free row to where it
      // wants to be, a tie going below.
      row.set(anchor, 0);
      const taken = new Set([0]);
      for (const id of byDesire.filter((id) => id !== anchor)) {
        const want = desired(id);
        let best: number | null = null;
        for (let distance = 0; best === null; distance += 1) {
          for (const candidate of [Math.round(want) + distance, Math.round(want) - distance]) {
            if (!taken.has(candidate) && best === null) best = candidate;
          }
          if (distance > members.length + 4) best = Math.max(...taken) + 1;
        }
        const chosen = best === 0 ? 1 : best;
        taken.add(chosen);
        row.set(id, chosen);
      }
    } else {
      // Past the spine — a publisher fan: spread evenly around the parents.
      const centre = byDesire.reduce((sum, id) => sum + desired(id), 0) / Math.max(1, byDesire.length);
      byDesire.forEach((id, index) => row.set(id, centre + index - (byDesire.length - 1) / 2));
    }
    for (const id of members) positions.set(id, { x: column * LAYOUT.columnGap, y: row.get(id)! * LAYOUT.rowGap });
  }

  // Parked one column past the graph, stacked.
  const after = (columnIndexes.at(-1) ?? -1) + 1;
  lonely.forEach((id, index) => {
    positions.set(id, { x: after * LAYOUT.columnGap, y: (index - (lonely.length - 1) / 2) * LAYOUT.rowGap });
  });

  return positions;
}

/**
 * The longest path, walked back from its deepest node. When the last column
 * is a fan of end nodes (four publishers), the spine stops at the node they
 * share, so the fan spreads evenly around it instead of hanging off one of
 * them. Between equal parents, an unconditional edge wins, then the parent
 * declared first.
 */
function pickSpine(
  connected: readonly string[],
  depth: ReadonlyMap<string, number>,
  parents: ReadonlyMap<string, LayoutEdge[]>,
  children: ReadonlyMap<string, string[]>,
  ids: readonly string[],
): string[] {
  if (connected.length === 0) return [];
  let deepest = Math.max(...connected.map((id) => depth.get(id)!));
  let ends = connected.filter((id) => depth.get(id) === deepest);
  if (ends.length > 1 && ends.every((id) => children.get(id)!.length === 0) && deepest > 0) {
    deepest -= 1;
    ends = connected.filter((id) => depth.get(id) === deepest);
  }
  const declared = (a: string, b: string) => ids.indexOf(a) - ids.indexOf(b);
  let current: string | undefined = [...ends].sort(declared)[0];
  const path: string[] = [];
  while (current !== undefined) {
    path.push(current);
    const level = depth.get(current)! - 1;
    const candidates = parents
      .get(current)!
      .filter((edge) => depth.get(edge.source) === level)
      .sort((a, b) => Number(Boolean(a.when?.length)) - Number(Boolean(b.when?.length)) || declared(a.source, b.source));
    current = candidates[0]?.source;
  }
  return path;
}
