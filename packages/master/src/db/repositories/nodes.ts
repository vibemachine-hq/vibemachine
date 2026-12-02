import type {
  Device,
  GpuInfo,
  DeviceKind,
  DeviceMatch,
  DeviceProtect,
  Node,
  NodeCapacity,
  NodeHeartbeat,
  NodeLogLevel,
  NodeLogLine,
  NodeStatus,
} from '@vibem/shared';
import { effectiveNodeResources, effectiveNodeSettings } from '@vibem/shared';
import { and, asc, desc, eq, gt, inArray, lt, lte, or, sql } from 'drizzle-orm';
import { devices, nodeLogLines, nodePurges, nodes } from '../schema.js';
import { defined, hasKeys, type RepoContext, bump } from './context.js';

/** Conservative defaults for a new node (Pi-sized); the owner tunes them in node settings. */
export const DEFAULT_NODE_CAPACITY: NodeCapacity = {
  max_runs: 1,
  min_free_ram_mb: 1024,
  max_temp_c: 80,
};

/** The node's capacity without the legacy `cpu_limit` / `mem_limit_mb` older rows still store (task VM-187). */
function currentCapacity(stored: NodeCapacity): NodeCapacity {
  const { max_runs, min_free_ram_mb, max_temp_c } = stored;
  return { max_runs, min_free_ram_mb, max_temp_c };
}

export interface NodeInput {
  name: string;
  arch: string;
  status?: NodeStatus;
  labels?: Record<string, string>;
  taints?: string[];
  capacity?: Partial<NodeCapacity>;
  work_windows?: string[];
  vibem_version?: string;
}

/** Devices are managed through `DeviceRepository`; `effective_resources` is computed. */
export type NodeUpdate = Partial<Omit<Node, 'id' | 'devices' | 'effective_resources' | 'effective_settings'>>;

export interface DeviceInput {
  node_id: string;
  kind: DeviceKind;
  match: DeviceMatch;
  label?: string;
  name?: string;
  dev_path?: string | null;
  last_seen_at?: string | null;
  connected?: boolean;
  expose?: boolean;
  exclusive?: boolean;
  protect?: DeviceProtect;
  allowed_projects?: string[];
  all_projects?: boolean;
  gpu?: GpuInfo | null;
}

export type DeviceUpdate = Partial<Omit<Device, 'id' | 'node_id'>>;

type NodeRow = typeof nodes.$inferSelect;

export function nodeRepository({ db, newId }: RepoContext) {
  const toNode = (row: NodeRow, nodeDevices: Device[]): Node => {
    const effective_resources = effectiveNodeResources(row.resources, row.last_heartbeat, row.settings);
    return {
      ...row,
      capacity: currentCapacity(row.capacity),
      effective_resources,
      effective_settings: effectiveNodeSettings({ ...row, effective_resources }),
      devices: nodeDevices,
    };
  };
  const withDevices = (row: NodeRow): Node =>
    toNode(row, db.select().from(devices).where(eq(devices.node_id, row.id)).orderBy(asc(devices.id)).all());

  return {
    create(input: NodeInput): Node {
      const row = db
        .insert(nodes)
        .values({
          id: newId(),
          name: input.name,
          arch: input.arch,
          status: input.status ?? 'ready',
          labels: input.labels ?? {},
          taints: input.taints ?? [],
          capacity: { ...DEFAULT_NODE_CAPACITY, ...input.capacity },
          work_windows: input.work_windows ?? [],
          last_heartbeat: null,
          vibem_version: input.vibem_version ?? '',
        })
        .returning()
        .get();
      return toNode(row, []);
    },

    /** Node with its devices. */
    get(id: string): Node | undefined {
      const row = db.select().from(nodes).where(eq(nodes.id, id)).get();
      return row && withDevices(row);
    },

    getByName(name: string): Node | undefined {
      const row = db.select().from(nodes).where(eq(nodes.name, name)).get();
      return row && withDevices(row);
    },

    list(): Node[] {
      const rows = db.select().from(nodes).orderBy(asc(nodes.name)).all();
      const byNode = new Map<string, Device[]>();
      for (const d of db.select().from(devices).orderBy(asc(devices.id)).all()) {
        const list = byNode.get(d.node_id) ?? [];
        list.push(d);
        byNode.set(d.node_id, list);
      }
      return rows.map((row) => toNode(row, byNode.get(row.id) ?? []));
    },

    /** A status other than `cordoned` clears `cordon_reason` (task VM-450). */
    update(id: string, patch: NodeUpdate): Node | undefined {
      const values = defined(
        patch.status && patch.status !== 'cordoned' && patch.cordon_reason === undefined
          ? { ...patch, cordon_reason: null }
          : patch,
      );
      if (!hasKeys(values)) return this.get(id);
      const row = db
        .update(nodes)
        .set({ ...values, ...bump() })
        .where(eq(nodes.id, id))
        .returning()
        .get();
      return row && withDevices(row);
    },

    /**
     * Stores the last heartbeat (and optionally a status) without bumping `version`: heartbeats are telemetry, not
     * edits, so they never make an owner's `If-Match` stale.
     */
    recordHeartbeat(id: string, heartbeat: NodeHeartbeat): void {
      db.update(nodes).set({ last_heartbeat: heartbeat }).where(eq(nodes.id, id)).run();
    },

    /** Deletes the node and (FK cascade) its devices; its runs keep existing with `node_id = null`. */
    delete(id: string): boolean {
      return db.delete(nodes).where(eq(nodes.id, id)).run().changes > 0;
    },
  };
}

export function deviceRepository({ db, newId }: RepoContext) {
  return {
    create(input: DeviceInput): Device {
      return db
        .insert(devices)
        .values({
          id: newId(),
          node_id: input.node_id,
          kind: input.kind,
          match: input.match,
          label: input.label ?? '',
          name: input.name ?? '',
          dev_path: input.dev_path ?? null,
          last_seen_at: input.last_seen_at ?? null,
          connected: input.connected ?? false,
          expose: input.expose ?? false,
          exclusive: input.exclusive ?? false,
          protect: input.protect ?? 'none',
          allowed_projects: input.allowed_projects ?? [],
          all_projects: input.all_projects ?? false,
          lock_run_id: null,
          gpu: input.gpu ?? null,
          share: 'exclusive',
          max_shared_runs: null,
          shared_run_ids: [],
        })
        .returning()
        .get();
    },

    get(id: string): Device | undefined {
      return db.select().from(devices).where(eq(devices.id, id)).get();
    },

    list(nodeId: string): Device[] {
      return db.select().from(devices).where(eq(devices.node_id, nodeId)).orderBy(asc(devices.id)).all();
    },

    update(id: string, patch: DeviceUpdate): Device | undefined {
      const values = defined(patch);
      if (!hasKeys(values)) return this.get(id);
      return db
        .update(devices)
        .set({ ...values, ...bump() })
        .where(eq(devices.id, id))
        .returning()
        .get();
    },

    delete(id: string): boolean {
      return db.delete(devices).where(eq(devices.id, id)).run().changes > 0;
    },
  };
}

export interface NodePurge {
  node_id: string;
  project_id: string;
  slug: string;
  created_at: string;
  attempts: number;
  last_error: string | null;
}

/** Project purges a node still owes (task 454); re-sent when the node says hello. */
export function nodePurgeRepository({ db, now }: RepoContext) {
  return {
    /** Records (or keeps) the pending purge; `error` is the reason of the last failed attempt. */
    add(nodeId: string, project: { id: string; slug: string }, error: string | null, attempted: boolean): void {
      db.insert(nodePurges)
        .values({
          node_id: nodeId,
          project_id: project.id,
          slug: project.slug,
          created_at: now(),
          attempts: attempted ? 1 : 0,
          last_error: error,
        })
        .onConflictDoUpdate({
          target: [nodePurges.node_id, nodePurges.project_id],
          set: { last_error: error, attempts: sql`${nodePurges.attempts} + ${attempted ? 1 : 0}` },
        })
        .run();
    },

    list(nodeId?: string): NodePurge[] {
      const q = db.select().from(nodePurges);
      return (nodeId ? q.where(eq(nodePurges.node_id, nodeId)) : q)
        .orderBy(asc(nodePurges.created_at), asc(nodePurges.project_id))
        .all();
    },

    remove(nodeId: string, projectId: string): boolean {
      return (
        db
          .delete(nodePurges)
          .where(and(eq(nodePurges.node_id, nodeId), eq(nodePurges.project_id, projectId)))
          .run().changes > 0
      );
    },
  };
}

/** The node agents' own logs (task VM-470): appended once per `(boot, seq)`, pruned by count and age. */
export function nodeLogRepository({ db }: RepoContext) {
  return {
    /** The newest stored line's process and seq (dedupe of re-sent buffers). */
    last(nodeId: string): { boot: string; seq: number; received_at: string } | null {
      return (
        db
          .select({ boot: nodeLogLines.boot, seq: nodeLogLines.seq, received_at: nodeLogLines.received_at })
          .from(nodeLogLines)
          .where(eq(nodeLogLines.node_id, nodeId))
          .orderBy(desc(nodeLogLines.id))
          .limit(1)
          .get() ?? null
      );
    },

    /** The seqs stored of one node process (`boot`). */
    seqs(nodeId: string, boot: string): Set<number> {
      const rows = db
        .select({ seq: nodeLogLines.seq })
        .from(nodeLogLines)
        .where(and(eq(nodeLogLines.node_id, nodeId), eq(nodeLogLines.boot, boot)))
        .all();
      return new Set(rows.map((r) => r.seq));
    },

    append(nodeId: string, boot: string, lines: readonly NodeLogLine[], receivedAt: string): void {
      if (lines.length === 0) return;
      db.insert(nodeLogLines)
        .values(lines.map((l) => ({ node_id: nodeId, boot, ...l, received_at: receivedAt })))
        .run();
    },

    /** Keeps the newest `keep` lines received since `notBefore` (ISO). */
    prune(nodeId: string, keep: number, notBefore: string): void {
      const cut = db
        .select({ id: nodeLogLines.id })
        .from(nodeLogLines)
        .where(eq(nodeLogLines.node_id, nodeId))
        .orderBy(desc(nodeLogLines.id))
        .limit(1)
        .offset(keep)
        .get();
      db.delete(nodeLogLines)
        .where(
          and(
            eq(nodeLogLines.node_id, nodeId),
            or(lt(nodeLogLines.received_at, notBefore), cut ? lte(nodeLogLines.id, cut.id) : sql`0`),
          ),
        )
        .run();
    },

    /** The newest `tail` lines (of `levels`, all by default) received since `notBefore`, oldest first. */
    list(nodeId: string, opts: { tail: number; notBefore: string; levels?: readonly NodeLogLevel[] }): NodeLogLine[] {
      const rows = db
        .select({ seq: nodeLogLines.seq, at: nodeLogLines.at, level: nodeLogLines.level, text: nodeLogLines.text })
        .from(nodeLogLines)
        .where(
          and(
            eq(nodeLogLines.node_id, nodeId),
            gt(nodeLogLines.received_at, opts.notBefore),
            opts.levels ? inArray(nodeLogLines.level, [...opts.levels]) : undefined,
          ),
        )
        .orderBy(desc(nodeLogLines.id))
        .limit(opts.tail)
        .all();
      return rows.reverse();
    },
  };
}

export type NodeRepository = ReturnType<typeof nodeRepository>;
export type NodeLogRepository = ReturnType<typeof nodeLogRepository>;
export type NodePurgeRepository = ReturnType<typeof nodePurgeRepository>;
export type DeviceRepository = ReturnType<typeof deviceRepository>;
