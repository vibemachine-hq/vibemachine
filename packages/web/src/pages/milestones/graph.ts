/**
 * Dependency graph model (task VM-1023): tasks as nodes, `depends_on` as edges (dependency → dependent), laid out in
 * layers by the longest chain of dependencies before a task (layer 0 = nothing to wait for), rows ordered by
 * milestone order, then key. A **blocked chain** is a blocked or waiting task and everything that waits on it; the
 * **critical path** is the longest chain of unfinished tasks (by count; ties: lower keys). Only tasks with a
 * dependency in the graph or a dependent are drawn; cancelled tasks never, done ones only when asked. Pure.
 */
import type { BoardTask } from '../board/boardData.js';
import type { MilestoneView } from '@vibem/shared';

export interface GraphNode {
  task: BoardTask;
  layer: number;
  row: number;
  /** Blocked/waiting itself, or waits (transitively) on such a task. */
  blocked: boolean;
  critical: boolean;
}

export interface GraphEdge {
  /** The dependency's id. */
  from: string;
  /** The dependent's id. */
  to: string;
  blocked: boolean;
  critical: boolean;
}

export interface DependencyGraph {
  nodes: GraphNode[];
  edges: GraphEdge[];
  layers: number;
  /** Most nodes in one layer. */
  rows: number;
  /** Task ids on the critical path, first to last. */
  critical: string[];
}

const FINISHED = new Set(['done', 'cancelled']);
const STUCK = new Set(['blocked', 'waiting']);

const keyNumber = (k: string) => Number(k.slice(k.lastIndexOf('-') + 1)) || 0;

export function dependencyGraph(
  tasks: readonly BoardTask[],
  milestones: readonly Pick<MilestoneView, 'id' | 'order'>[],
  opts: { milestoneId?: string | null; showDone?: boolean } = {},
): DependencyGraph {
  const pool = tasks.filter(
    (t) =>
      t.status !== 'cancelled' &&
      (opts.showDone || t.status !== 'done') &&
      (!opts.milestoneId || t.milestone_id === opts.milestoneId),
  );
  const byId = new Map(pool.map((t) => [t.id, t]));
  const deps = new Map(pool.map((t) => [t.id, t.depends_on.filter((d) => byId.has(d) && d !== t.id)]));
  const hasDependent = new Set([...deps.values()].flat());
  const drawn = pool.filter((t) => deps.get(t.id)!.length > 0 || hasDependent.has(t.id));
  const drawnIds = new Set(drawn.map((t) => t.id));

  // Layers: the longest dependency chain before a task; a cycle is cut where it is found.
  const layerOf = new Map<string, number>();
  const visiting = new Set<string>();
  const layer = (id: string): number => {
    const known = layerOf.get(id);
    if (known !== undefined) return known;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const l = Math.max(-1, ...deps.get(id)!.map(layer)) + 1;
    visiting.delete(id);
    layerOf.set(id, l);
    return l;
  };
  for (const t of drawn) layer(t.id);

  // Blocked chains flow from a stuck task to everything that waits on it.
  const blockedOf = new Map<string, boolean>();
  const blocked = (id: string, seen = new Set<string>()): boolean => {
    const known = blockedOf.get(id);
    if (known !== undefined) return known;
    if (seen.has(id)) return false;
    seen.add(id);
    const b = STUCK.has(byId.get(id)!.status) || deps.get(id)!.some((d) => blocked(d, seen));
    blockedOf.set(id, b);
    return b;
  };

  // Critical path: the longest chain of unfinished tasks.
  const open = (id: string) => !FINISHED.has(byId.get(id)!.status);
  const chain = new Map<string, { len: number; prev: string | null }>();
  const longest = (id: string, seen = new Set<string>()): { len: number; prev: string | null } => {
    const known = chain.get(id);
    if (known) return known;
    if (seen.has(id)) return { len: 1, prev: null };
    seen.add(id);
    let best: { len: number; prev: string | null } = { len: 1, prev: null };
    for (const d of [...deps.get(id)!].sort((a, b) => keyNumber(byId.get(a)!.key) - keyNumber(byId.get(b)!.key))) {
      if (!open(d)) continue;
      const c = longest(d, seen);
      if (c.len + 1 > best.len) best = { len: c.len + 1, prev: d };
    }
    chain.set(id, best);
    return best;
  };
  let end: string | null = null;
  let endLen = 0;
  for (const t of [...drawn].sort((a, b) => keyNumber(a.key) - keyNumber(b.key))) {
    if (!open(t.id)) continue;
    const c = longest(t.id);
    if (c.len > endLen) {
      endLen = c.len;
      end = t.id;
    }
  }
  const critical: string[] = [];
  // A cycle can chain back to a task already on the path: stop there.
  for (let id = endLen >= 2 ? end : null; id && !critical.includes(id); id = chain.get(id)?.prev ?? null) {
    critical.unshift(id);
  }
  const onPath = new Set(critical);

  const msOrder = new Map(milestones.map((m) => [m.id, m.order]));
  const ms = (t: BoardTask) => (t.milestone_id ? (msOrder.get(t.milestone_id) ?? Number.MAX_SAFE_INTEGER) : Infinity);
  const perLayer = new Map<number, BoardTask[]>();
  for (const t of drawn) perLayer.set(layerOf.get(t.id)!, [...(perLayer.get(layerOf.get(t.id)!) ?? []), t]);
  const nodes: GraphNode[] = [];
  for (const [l, list] of [...perLayer.entries()].sort((a, b) => a[0] - b[0])) {
    list.sort((a, b) => ms(a) - ms(b) || keyNumber(a.key) - keyNumber(b.key));
    list.forEach((task, row) =>
      nodes.push({ task, layer: l, row, blocked: blocked(task.id), critical: onPath.has(task.id) }),
    );
  }
  const edges: GraphEdge[] = [];
  for (const t of drawn) {
    for (const d of deps.get(t.id)!) {
      if (!drawnIds.has(d)) continue;
      const i = critical.indexOf(d);
      edges.push({
        from: d,
        to: t.id,
        blocked: blocked(d),
        critical: i >= 0 && critical[i + 1] === t.id,
      });
    }
  }
  return {
    nodes,
    edges,
    layers: perLayer.size ? Math.max(...perLayer.keys()) + 1 : 0,
    rows: Math.max(0, ...[...perLayer.values()].map((l) => l.length)),
    critical,
  };
}

/** A node's outline (VM-1185): orange = critical path, dashed = blocked chain (red unless also critical). */
export function nodeBorder(n: { critical: boolean; blocked: boolean }): string {
  if (!n.critical && !n.blocked) return 'border border-bd bg-s2';
  return [
    'border-2',
    n.blocked ? 'border-dashed' : '',
    n.critical ? 'border-ac' : 'border-red',
    n.blocked ? 'bg-red/10' : 'bg-ac/10',
  ]
    .filter(Boolean)
    .join(' ');
}
