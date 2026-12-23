/**
 * Label contract and node inventory (SPEC §17.28, task 180): everything VibeMachine creates on a node carries
 * `vibem.*` labels; nodes report their containers, images, volumes and networks to the master (`inventory` message
 * on the node channel), managed and unmanaged alike (unmanaged ones are read-only).
 */
import { z } from 'zod';
import { Timestamp } from './common.js';
import { named } from './registry.js';

/** Docker label keys of the contract. */
export const VIBEM_LABELS = {
  managed: 'vibem.managed',
  project: 'vibem.project',
  kind: 'vibem.kind',
  run: 'vibem.run',
  task: 'vibem.task',
  job: 'vibem.job',
  createdBy: 'vibem.created_by',
  /** ULID of the node that created the object (task 232): several nodes/masters may share one Docker daemon, so
   * reaping and orphan auto-stops only touch objects labelled with their own node. */
  node: 'vibem.node',
  /** Share key of a shared session container (VM-2121): it hosts the live controller sessions of its project on the
   * node, and its run label names the share, not a run. */
  share: 'vibem.share',
} as const;

export const MANAGED_KINDS = [
  'run',
  'controller',
  'chat',
  'test_stack',
  'browser',
  'terminal',
  'mcp_install',
  /** stdio MCP servers of integrations (task VM-1058): live as long as the node process that started them. */
  'mcp_sidecar',
  'image_build',
  'job',
] as const;
export const ManagedKind = named('ManagedKind', z.enum(MANAGED_KINDS));
export type ManagedKind = z.infer<typeof ManagedKind>;

export const CREATED_BY = ['agent', 'owner', 'automation', 'system'] as const;
export const CreatedBy = named('CreatedBy', z.enum(CREATED_BY));
export type CreatedBy = z.infer<typeof CreatedBy>;

export interface ManagedLabelInput {
  kind: ManagedKind;
  createdBy: CreatedBy;
  /** Project ULID. */
  project?: string | undefined;
  run?: string | undefined;
  task?: string | undefined;
  job?: string | undefined;
  /** ULID of the creating node. */
  node?: string | undefined;
}

/** The `vibem.*` labels of a managed object (unset ids are omitted). */
export function managedLabels(input: ManagedLabelInput): Record<string, string> {
  const out: Record<string, string> = {
    [VIBEM_LABELS.managed]: 'true',
    [VIBEM_LABELS.kind]: input.kind,
    [VIBEM_LABELS.createdBy]: input.createdBy,
  };
  if (input.project) out[VIBEM_LABELS.project] = input.project;
  if (input.run) out[VIBEM_LABELS.run] = input.run;
  if (input.task) out[VIBEM_LABELS.task] = input.task;
  if (input.job) out[VIBEM_LABELS.job] = input.job;
  if (input.node) out[VIBEM_LABELS.node] = input.node;
  return out;
}

/** Most entries per inventory list (a node with more reports the first ones and sets `truncated`). */
export const INVENTORY_MAX_ITEMS = 500;

const Labels = z.record(z.string().max(256), z.string().max(1024));

/** Ownership fields derived from the labels (`managed` = `vibem.managed=true`). */
const Ownership = {
  managed: z.boolean(),
  project_id: z.string().max(64).nullable(),
  kind: z.string().max(32).nullable(),
};

export const InventoryPort = z.object({
  private: z.int().min(0).max(65535),
  public: z.int().min(0).max(65535).nullable(),
  ip: z.string().max(64).nullable(),
  type: z.string().max(8),
});

export const ORPHAN_REASONS = ['run_ended', 'run_unknown', 'project_archived', 'project_unknown'] as const;

export const ContainerOrphan = named(
  'ContainerOrphan',
  z.object({
    reason: z.enum(ORPHAN_REASONS),
    /** When the master first saw the container orphaned. */
    since: Timestamp,
    /** When a running orphan is (or was) auto-stopped. */
    stop_at: Timestamp,
    /** Set once the auto-stop was sent; `stop_error` when the node refused or failed. */
    stopped_at: Timestamp.nullable(),
    stop_error: z.string().nullable(),
  }),
);
export type ContainerOrphan = z.infer<typeof ContainerOrphan>;

export const InventoryContainer = named(
  'InventoryContainer',
  z.object({
    id: z.string().max(128),
    name: z.string().max(256),
    image: z.string().max(512),
    /** Docker state: created, running, paused, restarting, removing, exited, dead. */
    state: z.string().max(32),
    /** Docker status text, e.g. "Up 3 minutes". */
    status: z.string().max(256),
    created_at: Timestamp,
    ports: z.array(InventoryPort).max(64),
    labels: Labels,
    ...Ownership,
    run_id: z.string().max(64).nullable(),
    /**
     * Set by the master in its views (never trusted from a node): the container's run has ended or its project is
     * archived/deleted (SPEC §17.28 hygiene, task 234). Running orphans are stopped at `stop_at`.
     */
    orphan: ContainerOrphan.nullable().optional(),
  }),
);
export type InventoryContainer = z.infer<typeof InventoryContainer>;

export const InventoryImage = named(
  'InventoryImage',
  z.object({
    id: z.string().max(128),
    tags: z.array(z.string().max(512)).max(64),
    /**
     * Docker RepoDigests (`repo@sha256:<hex>`, task VM-1578): how a digest-pinned image (`repo:tag@sha256:<hex>`) is
     * found in the inventory. Absent from nodes older than VM-1578.
     */
    digests: z.array(z.string().max(512)).max(64).optional(),
    size_bytes: z.number().min(0),
    created_at: Timestamp,
    /** Containers (any state) using the image. */
    containers: z.int().min(0),
    labels: Labels,
    ...Ownership,
  }),
);
export type InventoryImage = z.infer<typeof InventoryImage>;

export const InventoryVolume = named(
  'InventoryVolume',
  z.object({
    name: z.string().max(256),
    driver: z.string().max(64),
    created_at: Timestamp.nullable(),
    labels: Labels,
    ...Ownership,
  }),
);
export type InventoryVolume = z.infer<typeof InventoryVolume>;

export const InventoryNetwork = named(
  'InventoryNetwork',
  z.object({
    id: z.string().max(128),
    name: z.string().max(256),
    driver: z.string().max(64),
    labels: Labels,
    ...Ownership,
  }),
);
export type InventoryNetwork = z.infer<typeof InventoryNetwork>;

/** What a node reports (node → master `inventory` message). */
export const NodeInventory = named(
  'NodeInventory',
  z.object({
    collected_at: Timestamp,
    containers: z.array(InventoryContainer).max(INVENTORY_MAX_ITEMS),
    images: z.array(InventoryImage).max(INVENTORY_MAX_ITEMS),
    volumes: z.array(InventoryVolume).max(INVENTORY_MAX_ITEMS),
    networks: z.array(InventoryNetwork).max(INVENTORY_MAX_ITEMS),
    /** Some list had more than `INVENTORY_MAX_ITEMS` entries. */
    truncated: z.boolean(),
    /** Set when the node could not read its container runtime (no docker); the lists are then empty. */
    error: z.string().max(1024).nullable(),
  }),
);
export type NodeInventory = z.infer<typeof NodeInventory>;

/** `GET /nodes/:id/inventory`: the node's last report (`inventory: null` before the first one). */
export const NodeInventoryView = named(
  'NodeInventoryView',
  z.object({
    node_id: z.string(),
    node_name: z.string(),
    /** When the master received the report. */
    received_at: Timestamp.nullable(),
    inventory: NodeInventory.nullable(),
  }),
);
export type NodeInventoryView = z.infer<typeof NodeInventoryView>;

/** A container of the project-wide view (`GET /projects/:id/containers`) with its node. */
export const ProjectContainer = named(
  'ProjectContainer',
  InventoryContainer.extend({ node_id: z.string(), node_name: z.string() }),
);
export type ProjectContainer = z.infer<typeof ProjectContainer>;

/** Project's containers, images and volumes across nodes (from the nodes' last inventory reports). */
export const ProjectContainers = named(
  'ProjectContainers',
  z.object({
    containers: z.array(ProjectContainer),
    images: z.array(InventoryImage.extend({ node_id: z.string(), node_name: z.string() })),
    volumes: z.array(InventoryVolume.extend({ node_id: z.string(), node_name: z.string() })),
  }),
);
export type ProjectContainers = z.infer<typeof ProjectContainers>;

/** `GET /nodes/:id/containers/:container/logs` */
export const ContainerLogsQuery = named(
  'ContainerLogsQuery',
  z.object({
    /** Last lines only (default 200, max 5000). */
    tail: z.coerce.number().int().min(1).max(5000).optional(),
    /**
     * `true`: stream the log as `text/plain` (the last `tail` lines, then new output) until the container stops or
     * the client disconnects, instead of the JSON result (node protocol ≥ 10, task 258).
     */
    follow: z.enum(['true', 'false']).optional(),
  }),
);
export type ContainerLogsQuery = z.input<typeof ContainerLogsQuery>;

/** `DELETE /nodes/:id/{containers|images|volumes}/:ref` */
export const DockerRemoveQuery = named(
  'DockerRemoveQuery',
  z.object({
    /** Remove a running container / an image or volume in use. */
    force: z.enum(['true', 'false']).optional(),
  }),
);
export type DockerRemoveQuery = z.input<typeof DockerRemoveQuery>;

/** Result of a container/image/volume action (SPEC §17.28, task 233). */
export const DockerActionResult = named(
  'DockerActionResult',
  z.object({
    node_id: z.string(),
    node_name: z.string(),
    action: z.string(),
    /** The resolved object: container/image id or volume name. */
    target: z.string(),
    /** Readable name for output: container name, first image tag (else 12-char id), volume name (task 250). */
    name: z.string(),
    /** `{logs}` for logs, `{inspect}` (Docker's inspect JSON) for inspect, `{}` otherwise. */
    result: z.record(z.string(), z.unknown()),
  }),
  'Outcome of a Docker action on a node',
);
export type DockerActionResult = z.infer<typeof DockerActionResult>;

/** Result of `POST /nodes/:id/wipe-accounts` (task 214, SPEC §17.30.1). */
export const NodeAccountsWiped = named(
  'NodeAccountsWiped',
  z.object({
    node_id: z.string(),
    node_name: z.string(),
    /** Account ids whose node-local logins were removed. */
    removed: z.array(z.string()),
    /** Account ids skipped because a session holds them (wipe again after the session). */
    busy: z.array(z.string()),
  }),
  'Node-local account logins removed from a node',
);
export type NodeAccountsWiped = z.infer<typeof NodeAccountsWiped>;
