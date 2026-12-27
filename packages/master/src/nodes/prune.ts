/**
 * Docker prune with preview (SPEC §17.28, task 247): a `docker.prune` job removes the managed objects nobody needs any
 * more from a node's last inventory — stopped containers (not of active runs), images without containers (the
 * newest image of each project stays), and volumes of throwaway kinds (test stacks, MCP installs, jobs, browsers). Unmanaged objects, data volumes (unlabelled, e.g. `vibem-dev-data`) and objects a run labelled
 * `vibem.keep=true` (VM-1019: the node removes kept run images after their TTL) are never touched. `dry_run`
 * (the default) only lists them in the job log and result. Removal goes through {@link DockerActionService}, so each
 * removal is authorised and audited like a manual `vibem container rm`.
 */
import {
  inWorkWindows,
  nodeSetting,
  type InventoryContainer,
  type InventoryImage,
  type InventoryVolume,
  type JsonObject,
  type Node,
  type NodeInventory,
} from '@vibem/shared';
import type { Grant } from '../auth/tokens.js';
import type { Repositories } from '../db/index.js';
import type { JobRunner } from '../jobs/index.js';
import type { DockerActionService } from './docker-actions.js';
import type { NodeService } from './service.js';

/** Volume kinds a prune may remove (their data is disposable by design). */
export const PRUNABLE_VOLUME_KINDS = new Set(['test_stack', 'mcp_install', 'job', 'browser']);
const STOPPED = new Set(['exited', 'created', 'dead']);
const ACTIVE_RUN = new Set(['queued', 'starting', 'running']);

export interface PruneParams {
  node_id: string;
  /** Only objects labelled with this project. */
  project_id: string | null;
  containers: boolean;
  images: boolean;
  volumes: boolean;
  dry_run: boolean;
  /** Only objects created more than this many days ago (VM-1019). */
  older_than_days?: number;
  /** Only these targets of the plan (the owner's selection from a preview, VM-1019). */
  only?: string[];
}

/** The label a run sets on what must stay (node `proxy-policy` KEEP_LABEL, VM-884). */
export const KEEP_LABEL = 'vibem.keep';

export interface PruneItem {
  kind: 'container' | 'image' | 'volume';
  /** Container/image id or volume name. */
  target: string;
  name: string;
  reason: string;
}

/** What a prune would remove from `inv` (pure; `now` for the age option). */
export function planPrune(
  inv: NodeInventory,
  p: PruneParams,
  activeRuns: ReadonlySet<string>,
  now = Date.now(),
): PruneItem[] {
  const cutoff = p.older_than_days ? now - p.older_than_days * 86_400_000 : null;
  const oldEnough = (created: string | null) => cutoff === null || (created !== null && Date.parse(created) <= cutoff);
  const mine = (o: { managed: boolean; project_id: string | null; labels: Record<string, string> }) =>
    o.managed && (p.project_id === null || o.project_id === p.project_id) && o.labels[KEEP_LABEL] !== 'true';
  const out: PruneItem[] = [];
  if (p.containers) {
    for (const c of inv.containers as InventoryContainer[]) {
      if (!mine(c) || !STOPPED.has(c.state) || (c.run_id && activeRuns.has(c.run_id))) continue;
      if (!oldEnough(c.created_at)) continue;
      out.push({ kind: 'container', target: c.id, name: c.name, reason: `${c.kind ?? 'container'} ${c.state}` });
    }
  }
  if (p.images) {
    // Containers removed by this prune (they go first) no longer hold their image; with a selection only the selected.
    const removed = new Set(out.map((i) => i.target).filter((t) => !p.only || p.only.includes(t)));
    // The node counts by image id; a container's own `image` may be a name without its tag or a short id (VM-3088).
    const usesImage = (c: InventoryContainer, i: InventoryImage) =>
      c.image === i.id || i.tags.includes(c.image) || i.tags.includes(`${c.image}:latest`);
    const held = (i: InventoryImage) =>
      i.containers > inv.containers.filter((c) => removed.has(c.id) && usesImage(c, i)).length;
    const newest = new Map<string, InventoryImage>();
    for (const i of inv.images) {
      if (!i.managed || !i.project_id || i.tags.length === 0) continue;
      const cur = newest.get(i.project_id);
      if (!cur || i.created_at > cur.created_at) newest.set(i.project_id, i);
    }
    for (const i of inv.images as InventoryImage[]) {
      if (!mine(i) || held(i) || !oldEnough(i.created_at)) continue;
      if (i.project_id && newest.get(i.project_id)?.id === i.id) continue;
      out.push({
        kind: 'image',
        target: i.id,
        name: i.tags[0] ?? i.id.replace(/^sha256:/, '').slice(0, 12),
        reason: i.tags.length ? 'unused, not the newest of its project' : 'dangling',
      });
    }
  }
  if (p.volumes) {
    for (const v of inv.volumes as InventoryVolume[]) {
      if (!mine(v) || !v.kind || !PRUNABLE_VOLUME_KINDS.has(v.kind) || !oldEnough(v.created_at)) continue;
      out.push({ kind: 'volume', target: v.name, name: v.name, reason: `${v.kind} volume` });
    }
  }
  if (p.only) {
    const only = new Set(p.only);
    return out.filter((i) => only.has(i.target));
  }
  return out;
}

export function pruneRunner(
  nodes: Pick<NodeService, 'inventory' | 'load'> & Partial<Pick<NodeService, 'refreshInventory'>>,
  actions: Pick<DockerActionService, 'perform'>,
  repos: Pick<Repositories, 'runs'>,
): JobRunner {
  return async ({ job, params, log, progress, signal }) => {
    const p = params as unknown as PruneParams;
    const node = nodes.load(p.node_id);
    // Plan from a fresh report: the periodic one may be up to a minute old (task 262).
    const fresh = (await nodes.refreshInventory?.(node.id)) ?? false;
    const view = nodes.inventory(node.id);
    const inv = view.inventory;
    if (!inv) throw new Error(`node ${node.name} has not reported its inventory yet`);
    if (!fresh && view.received_at) {
      const age = Math.max(0, Math.round((Date.now() - Date.parse(view.received_at)) / 1000));
      log(`could not refresh the inventory of ${node.name}; planning from the report of ${age}s ago`);
    }
    const active = new Set(
      repos.runs
        .list({ node_id: node.id })
        .filter((r) => ACTIVE_RUN.has(r.status))
        .map((r) => r.id),
    );
    const items = planPrune(inv, p, active);
    log(`${p.dry_run ? 'would remove' : 'removing'} ${items.length} objects on ${node.name}`);
    const removed: PruneItem[] = [];
    const failed: (PruneItem & { error: string })[] = [];
    // Containers first: they hold images and volumes.
    for (const [n, item] of items.entries()) {
      signal.throwIfAborted();
      if (p.dry_run) {
        log(`would remove ${item.kind} ${item.name} (${item.reason})`);
        continue;
      }
      progress(Math.round((n / Math.max(1, items.length)) * 100), `${item.kind} ${item.name}`);
      const grant: Grant = { kind: 'owner' };
      try {
        await actions.perform(grant, job.created_by, {
          node: node.id,
          action: `${item.kind}.rm`,
          target: item.target,
        });
        removed.push(item);
        log(`removed ${item.kind} ${item.name} (${item.reason})`);
      } catch (err) {
        const error = String((err as Error)?.message ?? err).slice(0, 500);
        failed.push({ ...item, error });
        log(`failed ${item.kind} ${item.name}: ${error}`);
      }
    }
    // The job itself succeeded: its message and `failed` say what is left (VM-3076).
    progress(100, p.dry_run ? 'done' : `removed ${removed.length}${failed.length ? `, ${failed.length} failed` : ''}`);
    if (failed.length) log(`${failed.length} of ${items.length} objects could not be removed`);
    return {
      node_id: node.id,
      node_name: node.name,
      dry_run: p.dry_run,
      ...(p.dry_run ? { would_remove: items } : { removed, failed }),
    } as unknown as JsonObject;
  };
}

/** A scheduled prune runs at most once per this span per node (task VM-134). */
export const SCHEDULED_PRUNE_GAP_MS = 20 * 3600_000;

/**
 * Nodes whose scheduled prune is due now (node setting `maintenance.prune_window`, task VM-134): ready nodes inside
 * their window (owner time zone) that had no scheduled prune in the last {@link SCHEDULED_PRUNE_GAP_MS}.
 */
export function prunesDue(
  nodes: readonly Pick<Node, 'id' | 'status' | 'settings'>[],
  now: number,
  timeZone: string,
  last: ReadonlyMap<string, number>,
): string[] {
  return nodes
    .filter((n) => {
      const window = nodeSetting(n.settings, 'maintenance.prune_window');
      if (!window || n.status !== 'ready') return false;
      const prev = last.get(n.id);
      if (prev !== undefined && now - prev < SCHEDULED_PRUNE_GAP_MS) return false;
      try {
        return inWorkWindows(now, [window], timeZone);
      } catch {
        return false;
      }
    })
    .map((n) => n.id);
}

/** Scheduled prune params: stopped managed containers and unused images (data volumes stay), applied. */
export function scheduledPruneParams(nodeId: string): PruneParams {
  return { node_id: nodeId, project_id: null, containers: true, images: true, volumes: false, dry_run: false };
}
