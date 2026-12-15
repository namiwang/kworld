// The relation graph: entities as nodes, claims that point at another entity as
// edges. Used by the console's graph view and by `kworld graph`.

import type { StateView } from "./pack.ts";
import { isRef } from "./types.ts";
import type { World } from "./world.ts";

export interface GraphNode {
  id: string;
  name: string;
  type: string;
  /** Steps from the centre; 0 for the centre itself and for every node of a whole-world graph. */
  depth: number;
  /** Number of distinct neighbours in the full world, not only in this cut. */
  degree: number;
}

export interface GraphEdge {
  from: string;
  to: string;
  prop: string;
  /** The same claim also exists in the other direction (兄弟, adjacent and the like). */
  both?: boolean;
  /** For `together` edges: how many events the two took part in. */
  count?: number;
}

/** Edge kind for two entities that took part in the same events. It is not a property of the world. */
export const TOGETHER = "together";

export interface GraphView {
  center?: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
  /** Entities within reach that were left out to stay under the limit. */
  omitted: number;
}

export interface GraphOptions {
  /** Entity to grow the graph from. Without it, the best-connected entities of the world are taken. */
  center?: string;
  /** How many steps to follow from the centre. */
  depth?: number;
  /** Most nodes to return. */
  limit?: number;
  /** Also link entities that took part in at least this many events together. 0 or absent turns it off. */
  together?: number;
}

export function relationGraph(world: World, opts: GraphOptions = {}, state: StateView = world.state()): GraphView {
  const depth = Math.max(1, Math.min(opts.depth ?? 1, 4));
  const limit = Math.max(2, Math.min(opts.limit ?? 60, 400));

  // Every edge that holds in this state, one per (pair, prop); a claim made in both directions becomes one edge.
  const edges = new Map<string, GraphEdge>();
  const near = new Map<string, Set<string>>();
  const link = (a: string, b: string) => (near.get(a) ?? near.set(a, new Set()).get(a)!).add(b);
  for (const e of world.entities.values()) {
    for (const c of state.claims(e.id)) {
      if (!isRef(c.value) || c.value.ref === e.id || !world.entities.has(c.value.ref)) continue;
      const to = c.value.ref;
      const back = edges.get(`${to}\u0000${e.id}\u0000${c.prop}`);
      if (back) back.both = true;
      else edges.set(`${e.id}\u0000${to}\u0000${c.prop}`, { from: e.id, to, prop: c.prop });
      link(e.id, to);
      link(to, e.id);
    }
  }
  if (opts.together) {
    const shared = new Map<string, number>();
    for (const ev of world.events) {
      if (ev.order >= state.order) break;
      const ids = [...new Set(ev.participants.map((p) => p.id))].filter((id) => world.entities.has(id)).sort();
      for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) shared.set(`${ids[i]}\u0000${ids[j]}`, (shared.get(`${ids[i]}\u0000${ids[j]}`) ?? 0) + 1);
    }
    for (const [key, count] of shared) {
      if (count < opts.together) continue;
      const [from, to] = key.split("\u0000") as [string, string];
      edges.set(`${key}\u0000${TOGETHER}`, { from, to, prop: TOGETHER, both: true, count });
      link(from, to);
      link(to, from);
    }
  }
  const degree = (id: string) => near.get(id)?.size ?? 0;

  // Choose the nodes: breadth first from the centre, or the best-connected ones.
  const depthOf = new Map<string, number>();
  if (opts.center) {
    depthOf.set(opts.center, 0);
    let ring = [opts.center];
    for (let d = 1; d <= depth && ring.length; d++) {
      const next: string[] = [];
      for (const id of ring) for (const n of near.get(id) ?? []) if (!depthOf.has(n)) (depthOf.set(n, d), next.push(n));
      ring = next;
    }
  } else {
    for (const id of near.keys()) depthOf.set(id, 0);
  }
  const reach = [...depthOf.keys()].sort((a, b) => depthOf.get(a)! - depthOf.get(b)! || degree(b) - degree(a) || (a < b ? -1 : 1));
  const kept = new Set(reach.slice(0, limit));

  const node = (id: string): GraphNode => {
    const e = world.entities.get(id)!;
    return { id, name: e.names[0] ?? id, type: e.type, depth: depthOf.get(id)!, degree: degree(id) };
  };
  return {
    center: opts.center,
    nodes: [...kept].map(node),
    edges: [...edges.values()].filter((e) => kept.has(e.from) && kept.has(e.to)),
    omitted: reach.length - kept.size,
  };
}
