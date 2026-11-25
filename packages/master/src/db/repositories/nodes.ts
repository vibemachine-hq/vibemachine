import type {
  Device,
  DeviceKind,
  DeviceMatch,
  DeviceProtect,
  Node,
  NodeCapacity,
  NodeHeartbeat,
  NodeStatus,
} from '@vibem/shared';
import { effectiveNodeResources } from '@vibem/shared';
import { asc, eq } from 'drizzle-orm';
import { devices, nodes } from '../schema.js';
import { defined, hasKeys, type RepoContext, bump } from './context.js';

/** Conservative defaults for a new node (Pi-sized); the owner tunes them in node settings. */
export const DEFAULT_NODE_CAPACITY: NodeCapacity = {
  max_runs: 1,
  min_free_ram_mb: 1024,
  max_temp_c: 80,
  cpu_limit: 2,
  mem_limit_mb: 3072,
};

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
export type NodeUpdate = Partial<Omit<Node, 'id' | 'devices' | 'effective_resources'>>;

export interface DeviceInput {
  node_id: string;
  kind: DeviceKind;
  match: DeviceMatch;
  label?: string;
  connected?: boolean;
  expose?: boolean;
  exclusive?: boolean;
  protect?: DeviceProtect;
}

export type DeviceUpdate = Partial<Omit<Device, 'id' | 'node_id'>>;

type NodeRow = typeof nodes.$inferSelect;

export function nodeRepository({ db, newId }: RepoContext) {
  const toNode = (row: NodeRow, nodeDevices: Device[]): Node => ({
    ...row,
    effective_resources: effectiveNodeResources(row.resources, row.last_heartbeat),
    devices: nodeDevices,
  });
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

    update(id: string, patch: NodeUpdate): Node | undefined {
      const values = defined(patch);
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
          connected: input.connected ?? false,
          expose: input.expose ?? false,
          exclusive: input.exclusive ?? false,
          protect: input.protect ?? 'none',
          lock_run_id: null,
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

export type NodeRepository = ReturnType<typeof nodeRepository>;
export type DeviceRepository = ReturnType<typeof deviceRepository>;
