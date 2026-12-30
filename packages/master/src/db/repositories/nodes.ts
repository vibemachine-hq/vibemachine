import type {
  Device,
  GpuInfo,
  DeviceKind,
  DeviceMatch,
  DeviceProtect,
  NetworkDevice,
  Node,
  NodeCapacity,
  NodeHeartbeat,
  NodeHistoryResolution,
  NodeHistorySample,
  NodeLogLevel,
  NodeLogLine,
  NodeStatus,
} from '@vibem/shared';
import { effectiveNodeResources, effectiveNodeSettings } from '@vibem/shared';
import { and, asc, desc, eq, gt, gte, inArray, lt, lte, or, sql } from 'drizzle-orm';
import type { SQLiteColumn } from 'drizzle-orm/sqlite-core';
import { devices, networkDevices, nodeLogLines, nodePurges, nodeSamples, nodes } from '../schema.js';
import { defined, hasKeys, type RepoContext, bump, prepared } from './context.js';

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
/** The fields the master changes on its own (task VM-729): see `setState`. */
export type NodeStatePatch = Pick<NodeUpdate, 'status' | 'cordon_reason' | 'arch' | 'vibem_version'>;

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

  const write = (id: string, patch: NodeUpdate, bumpVersion: boolean): Node | undefined => {
    const values = defined(
      patch.status && patch.status !== 'cordoned' && patch.cordon_reason === undefined
        ? { ...patch, cordon_reason: null }
        : patch,
    );
    if (!hasKeys(values)) {
      const row = db.select().from(nodes).where(eq(nodes.id, id)).get();
      return row && withDevices(row);
    }
    const row = db
      .update(nodes)
      .set(bumpVersion ? { ...values, ...bump() } : values)
      .where(eq(nodes.id, id))
      .returning()
      .get();
    return row && withDevices(row);
  };
  const known = prepared(() =>
    db
      .select({ id: nodes.id })
      .from(nodes)
      .where(eq(nodes.id, sql.placeholder('id')))
      .prepare(),
  );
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

    /** Whether the node exists, without its JSON: asked for every message of its channel (VM-3081). */
    exists(id: string): boolean {
      return known().get({ id }) !== undefined;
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
      return write(id, patch, true);
    },

    /**
     * A state change the master makes on its own (task VM-729): status and cordon reason (sweep, back online, protocol
     * and update cordons, drain end) and the arch/version a node reports on hello. Like heartbeats, these are not
     * edits: `version` stays, so an owner's open edit (`If-Match`) does not turn stale. Owner actions use `update`.
     */
    setState(id: string, patch: NodeStatePatch): Node | undefined {
      return write(id, patch, false);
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

export type NetworkDeviceInput = Pick<
  NetworkDevice,
  'name' | 'host' | 'port' | 'username' | 'credential' | 'notes' | 'allowed_projects' | 'all_projects'
>;
export type NetworkDeviceState = Partial<Pick<NetworkDevice, 'online' | 'last_seen_at' | 'lock_run_id' | 'owner_use'>>;

/** Network test devices (task VM-3120). */
export function networkDeviceRepository({ db, newId }: RepoContext) {
  const get = (id: string): NetworkDevice | undefined =>
    db.select().from(networkDevices).where(eq(networkDevices.id, id)).get();
  return {
    get,

    create(input: NetworkDeviceInput): NetworkDevice {
      return db
        .insert(networkDevices)
        .values({ ...input, id: newId() })
        .returning()
        .get();
    },

    list(): NetworkDevice[] {
      return db.select().from(networkDevices).orderBy(asc(networkDevices.name), asc(networkDevices.id)).all();
    },

    /** An edit of the owner. */
    update(id: string, patch: Partial<NetworkDeviceInput>): NetworkDevice | undefined {
      const values = defined(patch);
      if (!hasKeys(values)) return get(id);
      return db
        .update(networkDevices)
        .set({ ...values, ...bump() })
        .where(eq(networkDevices.id, id))
        .returning()
        .get();
    },

    /** Checks, holds and "in use" marks: no edits, so `version` stays and an open form is not stale. */
    setState(id: string, patch: NetworkDeviceState): NetworkDevice | undefined {
      return db.update(networkDevices).set(patch).where(eq(networkDevices.id, id)).returning().get();
    },

    delete(id: string): boolean {
      return db.delete(networkDevices).where(eq(networkDevices.id, id)).run().changes > 0;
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

/** One heartbeat's values for the resource history (task VM-310); absent values are not counted. */
export interface NodeSampleInput {
  cpu?: number | undefined;
  load1?: number | undefined;
  mem_used_mb?: number | undefined;
  mem_total_mb?: number | undefined;
  disk_used_mb?: number | undefined;
  disk_total_mb?: number | undefined;
  temperature?: number | undefined;
  /** The agent's own memory (task VM-687), MB. */
  agent_rss_mb?: number | undefined;
  agent_heap_used_mb?: number | undefined;
  agent_heap_limit_mb?: number | undefined;
  /** The V8 heap left after the last major GC (task VM-726), MB. */
  agent_heap_live_mb?: number | undefined;
  agent_used_mb?: number | undefined;
  agent_file_mb?: number | undefined;
  agent_limit_mb?: number | undefined;
  agent_with_master?: boolean | undefined;
}

/** Node resource history (task VM-310): one row per node, resolution and bucket; heartbeats are folded in. */
export function nodeSampleRepository({ db }: RepoContext) {
  const num = (v: number | undefined) => (v !== undefined && Number.isFinite(v) ? v : undefined);
  const avg = (sum: number, n: number) => (n > 0 ? sum / n : null);
  return {
    /** Folds one heartbeat into the bucket starting at `at` (ISO) of resolution `by`. */
    add(nodeId: string, by: NodeHistoryResolution, at: string, input: NodeSampleInput): void {
      const cpu = num(input.cpu);
      const load = num(input.load1);
      const mem = num(input.mem_used_mb);
      const disk = num(input.disk_used_mb);
      const temp = num(input.temperature);
      const memTotal = num(input.mem_total_mb);
      const diskTotal = num(input.disk_total_mb);
      const rss = num(input.agent_rss_mb);
      const heap = num(input.agent_heap_used_mb);
      const heapLimit = num(input.agent_heap_limit_mb);
      const heapLive = num(input.agent_heap_live_mb);
      const used = num(input.agent_used_mb);
      const file = num(input.agent_file_mb);
      const limit = num(input.agent_limit_mb);
      const t = nodeSamples;
      // Highest of the stored and the new value; either may be null.
      const max = (col: SQLiteColumn, name: string) =>
        sql`max(coalesce(${col}, excluded.${sql.raw(name)}), coalesce(excluded.${sql.raw(name)}, ${col}))`;
      db.insert(t)
        .values({
          node_id: nodeId,
          by,
          at,
          heartbeats: 1,
          cpu_sum: cpu ?? 0,
          cpu_n: cpu === undefined ? 0 : 1,
          cpu_max: cpu ?? null,
          load_sum: load ?? 0,
          load_n: load === undefined ? 0 : 1,
          mem_used_sum: mem ?? 0,
          mem_n: mem === undefined ? 0 : 1,
          mem_used_max: mem ?? null,
          mem_total_mb: memTotal ?? null,
          disk_used_sum: disk ?? 0,
          disk_n: disk === undefined ? 0 : 1,
          disk_total_mb: diskTotal ?? null,
          temp_max: temp ?? null,
          agent_rss_sum: rss ?? 0,
          agent_rss_n: rss === undefined ? 0 : 1,
          agent_rss_max: rss ?? null,
          agent_heap_sum: heap ?? 0,
          agent_heap_n: heap === undefined ? 0 : 1,
          agent_heap_max: heap ?? null,
          agent_heap_limit_mb: heapLimit ?? null,
          agent_heap_live_sum: heapLive ?? 0,
          agent_heap_live_n: heapLive === undefined ? 0 : 1,
          agent_used_sum: used ?? 0,
          agent_used_n: used === undefined ? 0 : 1,
          agent_used_max: used ?? null,
          agent_file_sum: file ?? 0,
          agent_file_n: file === undefined ? 0 : 1,
          agent_limit_mb: limit ?? null,
          agent_with_master: input.agent_with_master === true,
        })
        .onConflictDoUpdate({
          target: [t.node_id, t.by, t.at],
          set: {
            heartbeats: sql`${t.heartbeats} + 1`,
            cpu_sum: sql`${t.cpu_sum} + excluded.cpu_sum`,
            cpu_n: sql`${t.cpu_n} + excluded.cpu_n`,
            cpu_max: sql`max(coalesce(${t.cpu_max}, excluded.cpu_max), coalesce(excluded.cpu_max, ${t.cpu_max}))`,
            load_sum: sql`${t.load_sum} + excluded.load_sum`,
            load_n: sql`${t.load_n} + excluded.load_n`,
            mem_used_sum: sql`${t.mem_used_sum} + excluded.mem_used_sum`,
            mem_n: sql`${t.mem_n} + excluded.mem_n`,
            mem_used_max: sql`max(coalesce(${t.mem_used_max}, excluded.mem_used_max), coalesce(excluded.mem_used_max, ${t.mem_used_max}))`,
            mem_total_mb: sql`coalesce(excluded.mem_total_mb, ${t.mem_total_mb})`,
            disk_used_sum: sql`${t.disk_used_sum} + excluded.disk_used_sum`,
            disk_n: sql`${t.disk_n} + excluded.disk_n`,
            disk_total_mb: sql`coalesce(excluded.disk_total_mb, ${t.disk_total_mb})`,
            temp_max: sql`max(coalesce(${t.temp_max}, excluded.temp_max), coalesce(excluded.temp_max, ${t.temp_max}))`,
            agent_rss_sum: sql`${t.agent_rss_sum} + excluded.agent_rss_sum`,
            agent_rss_n: sql`${t.agent_rss_n} + excluded.agent_rss_n`,
            agent_rss_max: max(t.agent_rss_max, 'agent_rss_max'),
            agent_heap_sum: sql`${t.agent_heap_sum} + excluded.agent_heap_sum`,
            agent_heap_n: sql`${t.agent_heap_n} + excluded.agent_heap_n`,
            agent_heap_max: max(t.agent_heap_max, 'agent_heap_max'),
            agent_heap_limit_mb: sql`coalesce(excluded.agent_heap_limit_mb, ${t.agent_heap_limit_mb})`,
            agent_heap_live_sum: sql`${t.agent_heap_live_sum} + excluded.agent_heap_live_sum`,
            agent_heap_live_n: sql`${t.agent_heap_live_n} + excluded.agent_heap_live_n`,
            agent_used_sum: sql`${t.agent_used_sum} + excluded.agent_used_sum`,
            agent_used_n: sql`${t.agent_used_n} + excluded.agent_used_n`,
            agent_used_max: max(t.agent_used_max, 'agent_used_max'),
            agent_file_sum: sql`${t.agent_file_sum} + excluded.agent_file_sum`,
            agent_file_n: sql`${t.agent_file_n} + excluded.agent_file_n`,
            // As last reported by a heartbeat with agent memory (RSS is always in it): no limit there = unlimited now.
            agent_limit_mb: sql`case when excluded.agent_rss_n > 0 then excluded.agent_limit_mb else ${t.agent_limit_mb} end`,
            agent_with_master: sql`case when excluded.agent_rss_n > 0 then excluded.agent_with_master else ${t.agent_with_master} end`,
          },
        })
        .run();
    },

    /** The buckets of `by` starting at or after `since` (ISO), oldest first. */
    list(nodeId: string, by: NodeHistoryResolution, since: string): NodeHistorySample[] {
      const rows = db
        .select()
        .from(nodeSamples)
        .where(and(eq(nodeSamples.node_id, nodeId), eq(nodeSamples.by, by), gte(nodeSamples.at, since)))
        .orderBy(asc(nodeSamples.at))
        .all();
      return rows.map((r) => ({
        at: r.at,
        heartbeats: r.heartbeats,
        cpu_pct: avg(r.cpu_sum, r.cpu_n),
        cpu_max_pct: r.cpu_max,
        load1: avg(r.load_sum, r.load_n),
        memory_used_mb: avg(r.mem_used_sum, r.mem_n),
        memory_max_mb: r.mem_used_max,
        memory_total_mb: r.mem_total_mb,
        disk_used_mb: avg(r.disk_used_sum, r.disk_n),
        disk_total_mb: r.disk_total_mb,
        temperature_max: r.temp_max,
        agent_rss_mb: avg(r.agent_rss_sum, r.agent_rss_n),
        agent_rss_max_mb: r.agent_rss_max,
        agent_heap_used_mb: avg(r.agent_heap_sum, r.agent_heap_n),
        agent_heap_max_mb: r.agent_heap_max,
        agent_heap_limit_mb: r.agent_heap_limit_mb,
        agent_heap_live_mb: avg(r.agent_heap_live_sum, r.agent_heap_live_n),
        agent_used_mb: avg(r.agent_used_sum, r.agent_used_n),
        agent_used_max_mb: r.agent_used_max,
        agent_file_mb: avg(r.agent_file_sum, r.agent_file_n),
        agent_limit_mb: r.agent_limit_mb,
        agent_with_master: r.agent_with_master,
      }));
    },

    /**
     * Raw buckets (sums and counts) of every node at `by` starting at or after `since`, oldest first — the Usage page
     * rolls them up into longer buckets (task VM-1011).
     */
    raw(by: NodeHistoryResolution, since: string): NodeSampleRaw[] {
      return db
        .select({
          node_id: nodeSamples.node_id,
          at: nodeSamples.at,
          cpu_sum: nodeSamples.cpu_sum,
          cpu_n: nodeSamples.cpu_n,
          cpu_max: nodeSamples.cpu_max,
          mem_used_sum: nodeSamples.mem_used_sum,
          mem_n: nodeSamples.mem_n,
          mem_used_max: nodeSamples.mem_used_max,
          mem_total_mb: nodeSamples.mem_total_mb,
          disk_used_sum: nodeSamples.disk_used_sum,
          disk_n: nodeSamples.disk_n,
          disk_total_mb: nodeSamples.disk_total_mb,
        })
        .from(nodeSamples)
        .where(and(eq(nodeSamples.by, by), gte(nodeSamples.at, since)))
        .orderBy(asc(nodeSamples.at))
        .all();
    },

    /** Removes the buckets of `by` that start before `before` (ISO); returns how many. */
    purge(by: NodeHistoryResolution, before: string): number {
      return db
        .delete(nodeSamples)
        .where(and(eq(nodeSamples.by, by), lt(nodeSamples.at, before)))
        .run().changes;
    },
  };
}

export type NodeRepository = ReturnType<typeof nodeRepository>;
export type NodeLogRepository = ReturnType<typeof nodeLogRepository>;
export type NodeSampleRepository = ReturnType<typeof nodeSampleRepository>;

/** A history bucket's sums and counts (task VM-1011). */
export interface NodeSampleRaw {
  node_id: string;
  at: string;
  cpu_sum: number;
  cpu_n: number;
  cpu_max: number | null;
  mem_used_sum: number;
  mem_n: number;
  mem_used_max: number | null;
  mem_total_mb: number | null;
  disk_used_sum: number;
  disk_n: number;
  disk_total_mb: number | null;
}
export type NodePurgeRepository = ReturnType<typeof nodePurgeRepository>;
export type NetworkDeviceRepository = ReturnType<typeof networkDeviceRepository>;
export type DeviceRepository = ReturnType<typeof deviceRepository>;
