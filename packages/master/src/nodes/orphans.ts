/**
 * Orphan detection (SPEC §17.28 hygiene, task 234): a managed container whose run has ended (or is unknown to this
 * master) or whose project is archived (or unknown) is an orphan. Orphans are flagged in the inventory views; running
 * ones are stopped after a grace period through the node's `docker.action` (task 233). A test stack a run left behind
 * is reported once as `run.leftover` activity (and by `leftovers(runId)` for the run summary).
 * Only containers labelled `vibem.node=<id of the reporting node>` count (task 232): nodes and other masters may share
 * one Docker daemon, and their containers (or unlabelled ones of older versions) are never this node's orphans.
 *
 * Kept run images (VM-884): a run's end removes the images it built through its Docker proxy except those labelled
 * `vibem.keep=true`. Those (and any a crashed node left) are removed through the node's `docker.action` once the run
 * ended `runtime.run_image_ttl_hours` (node setting, default 72) ago and no container uses them.
 */
import { TERMINAL_RUN_STATUSES } from '../auth/tokens.js';
import {
  nodeSetting,
  RUN_STATUSES,
  VIBEM_LABELS,
  type ContainerOrphan,
  type InventoryContainer,
  type InventoryImage,
  type Node,
  type ORPHAN_REASONS,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import type { NodeService } from './service.js';

/** Default grace period before a running orphan is stopped. */
export const ORPHAN_GRACE_MS = 10 * 60_000;
/** How often `start()` sweeps. */
export const ORPHAN_SWEEP_MS = 60_000;
/** A failed removal of an expired run image is tried again after this long. */
export const RUN_IMAGE_RETRY_MS = 60 * 60_000;

/** Sessions that hold a container: not ended, and not let go after their idle time. */
const LIVE_RUN_STATUSES = RUN_STATUSES.filter((s) => !TERMINAL_RUN_STATUSES.has(s) && s !== 'idle');

type Reason = (typeof ORPHAN_REASONS)[number];

export interface OrphanTrackerOptions {
  repos: Pick<Repositories, 'runs' | 'projects'>;
  nodes: Pick<NodeService, 'list' | 'inventory' | 'dockerAction'>;
  events?: EventBus;
  now?: () => number;
  graceMs?: number;
  sweepMs?: number;
  log?: (msg: string, data?: Record<string, unknown>) => void;
}

interface Tracked {
  orphan: ContainerOrphan;
  /** The auto-stop was sent (whatever the outcome): never retried automatically. */
  attempted: boolean;
}

/** A test stack container a run left running. */
export interface Leftover {
  node_id: string;
  node_name: string;
  container_id: string;
  name: string;
  state: string;
}

export class OrphanTracker {
  private readonly tracked = new Map<string, Tracked>();
  private readonly reported = new Set<string>();
  /** Expired run images whose removal was sent (`node/image id` → when), so a stale inventory sends it only once. */
  private readonly expiredSent = new Map<string, number>();
  private timer: NodeJS.Timeout | undefined;
  private sweeping: Promise<void> | undefined;
  private readonly now: () => number;
  private readonly graceMs: number;

  constructor(private readonly opts: OrphanTrackerOptions) {
    this.now = opts.now ?? Date.now;
    this.graceMs = opts.graceMs ?? ORPHAN_GRACE_MS;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.sweep(), this.opts.sweepMs ?? ORPHAN_SWEEP_MS);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.sweeping;
  }

  /**
   * Why the container reported by node `nodeId` is an orphan right now, or null. Unmanaged containers and containers
   * another node created (or without a node label) are never orphans.
   */
  reason(c: Pick<InventoryContainer, 'managed' | 'run_id' | 'project_id' | 'labels'>, nodeId: string): Reason | null {
    if (!c.managed || c.labels[VIBEM_LABELS.node] !== nodeId) return null;
    // A workspace terminal's container (task 481) carries the terminal id as its run label; the node reaps it. So does a
    // node script's container (a pipeline step, VM-1798): `vibem.job` = `vibem.run` = the script id, never a run row;
    // the script's own timeout ends it.
    const script = c.labels[VIBEM_LABELS.kind] === 'job' && c.labels[VIBEM_LABELS.job] === c.run_id;
    if (c.labels[VIBEM_LABELS.share]) {
      // The shared container of a project's controller chats (VM-2121) belongs to every live session on the node, not
      // to one run (VM-2337): left behind only when none is left.
      if (c.project_id && !this.hasLiveController(c.project_id, nodeId)) return 'run_ended';
    } else if (c.run_id && c.labels[VIBEM_LABELS.kind] !== 'terminal' && !script) {
      const run = this.opts.repos.runs.get(c.run_id);
      if (!run) return 'run_unknown';
      if (TERMINAL_RUN_STATUSES.has(run.status)) return 'run_ended';
    }
    if (c.project_id) {
      const project = this.opts.repos.projects.get(c.project_id);
      if (!project) return 'project_unknown';
      if (project.status === 'archived') return 'project_archived';
    }
    return null;
  }

  /** Whether a controller session of the project that has not ended is placed on the node in a container. */
  private hasLiveController(projectId: string, nodeId: string): boolean {
    return LIVE_RUN_STATUSES.some((status) =>
      this.opts.repos.runs
        .list({ project_id: projectId, node_id: nodeId, mode: 'controller', status })
        .some((r) => r.runtime !== 'host'),
    );
  }

  /** The orphan record of a container in a view (from the last sweep), or null. */
  orphanOf(nodeId: string, containerId: string): ContainerOrphan | null {
    return this.tracked.get(`${nodeId}/${containerId}`)?.orphan ?? null;
  }

  /** Test stack containers labelled with the run that are still present on a node (for the run summary). */
  leftovers(runId: string): Leftover[] {
    const out: Leftover[] = [];
    for (const node of this.opts.nodes.list()) {
      const inv = this.opts.nodes.inventory(node.id).inventory;
      for (const c of inv?.containers ?? []) {
        if (c.managed && c.run_id === runId && c.kind === 'test_stack' && c.state !== 'exited' && c.state !== 'dead') {
          out.push({ node_id: node.id, node_name: node.name, container_id: c.id, name: c.name, state: c.state });
        }
      }
    }
    return out;
  }

  /** One pass: update orphan records from the inventories, report leftovers, stop running orphans past grace. */
  sweep(): Promise<void> {
    this.sweeping ??= this.sweepNow().finally(() => {
      this.sweeping = undefined;
    });
    return this.sweeping;
  }

  private async sweepNow(): Promise<void> {
    const now = this.now();
    const seen = new Set<string>();
    const due: { nodeId: string; nodeName: string; c: InventoryContainer; t: Tracked }[] = [];
    for (const node of this.opts.nodes.list()) {
      const inv = this.opts.nodes.inventory(node.id).inventory;
      if (!inv) {
        // No report (e.g. master restart): keep what we know about this node's containers.
        for (const key of this.tracked.keys()) if (key.startsWith(`${node.id}/`)) seen.add(key);
        continue;
      }
      for (const c of inv.containers) {
        const reason = this.reason(c, node.id);
        if (!reason) continue;
        const key = `${node.id}/${c.id}`;
        seen.add(key);
        let t = this.tracked.get(key);
        if (!t || t.orphan.reason !== reason) {
          t = {
            orphan: {
              reason,
              since: new Date(now).toISOString(),
              stop_at: new Date(now + this.graceMs).toISOString(),
              stopped_at: null,
              stop_error: null,
            },
            attempted: false,
          };
          this.tracked.set(key, t);
          this.reportLeftover(node.id, node.name, c);
        }
        const running = c.state === 'running' || c.state === 'restarting' || c.state === 'paused';
        if (running && !t.attempted && Date.parse(t.orphan.stop_at) <= now)
          due.push({ nodeId: node.id, nodeName: node.name, c, t });
      }
    }
    for (const key of [...this.tracked.keys()]) if (!seen.has(key)) this.tracked.delete(key);
    for (const { nodeId, nodeName, c, t } of due) await this.autoStop(nodeId, nodeName, c, t);
    await this.removeExpiredImages(now);
  }

  /**
   * Run images (`vibem.kind=test_stack` with a run label, created on that node) whose run ended at least
   * `runtime.run_image_ttl_hours` ago and that no container uses (VM-884).
   */
  expiredImages(node: Pick<Node, 'id' | 'settings'>, images: InventoryImage[], now: number): InventoryImage[] {
    const ttlMs = nodeSetting(node.settings, 'runtime.run_image_ttl_hours') * 3_600_000;
    return images.filter((i) => {
      if (!i.managed || i.kind !== 'test_stack' || i.containers > 0) return false;
      if (i.labels[VIBEM_LABELS.node] !== node.id) return false;
      const runId = i.labels[VIBEM_LABELS.run];
      const run = runId ? this.opts.repos.runs.get(runId) : undefined;
      if (!run || !TERMINAL_RUN_STATUSES.has(run.status)) return false;
      const ended = Date.parse(run.ended_at ?? run.created_at);
      return Number.isFinite(ended) && ended + ttlMs <= now;
    });
  }

  private async removeExpiredImages(now: number): Promise<void> {
    const present = new Set<string>();
    for (const node of this.opts.nodes.list()) {
      const inv = this.opts.nodes.inventory(node.id).inventory;
      if (!inv) {
        for (const key of this.expiredSent.keys()) if (key.startsWith(`${node.id}/`)) present.add(key);
        continue;
      }
      for (const image of this.expiredImages(node, inv.images, now)) {
        const key = `${node.id}/${image.id}`;
        present.add(key);
        const sent = this.expiredSent.get(key);
        if (sent !== undefined && now - sent < RUN_IMAGE_RETRY_MS) continue;
        this.expiredSent.set(key, now);
        await this.removeImage(node, image);
      }
    }
    for (const key of [...this.expiredSent.keys()]) if (!present.has(key)) this.expiredSent.delete(key);
  }

  private async removeImage(node: Pick<Node, 'id' | 'name'>, image: InventoryImage): Promise<void> {
    let error: string | null = null;
    try {
      // Every tag goes (force); no container uses it (the inventory's count covers stopped ones too).
      const res = await this.opts.nodes.dockerAction(node.id, { action: 'image.rm', target: image.id, force: true });
      if (!res.ok) error = res.error?.message ?? 'remove failed';
    } catch (err) {
      error = (err as Error).message;
    }
    const name = image.tags[0] ?? image.id.replace(/^sha256:/, '').slice(0, 12);
    const runId = image.labels[VIBEM_LABELS.run]!;
    this.opts.log?.('expired run image removed', { node: node.name, image: name, run: runId, error });
    this.opts.events?.publish({
      type: 'docker.action',
      actor: 'system',
      ...(image.project_id ? { project_id: image.project_id } : {}),
      run_id: runId,
      node_id: node.id,
      summary: `image rm ${name} on ${node.name} (run ${runId} ended over runtime.run_image_ttl_hours ago)${
        error ? `: ${error}` : ''
      }`,
      data: {
        node_id: node.id,
        action: 'image.rm',
        target: image.id,
        name,
        force: true,
        reason: 'run_image_ttl',
        error,
      },
    });
  }

  private reportLeftover(nodeId: string, nodeName: string, c: InventoryContainer): void {
    if (c.kind !== 'test_stack' || !c.run_id || this.reported.has(c.id)) return;
    if (c.state === 'exited' || c.state === 'dead') return;
    this.reported.add(c.id);
    this.opts.events?.publish({
      type: 'run.leftover',
      actor: 'system',
      ...(c.project_id ? { project_id: c.project_id } : {}),
      ...(this.opts.repos.runs.get(c.run_id) ? { run_id: c.run_id } : {}),
      node_id: nodeId,
      summary: `run ${c.run_id} left test stack container ${c.name} running on ${nodeName}`,
      data: { node_id: nodeId, container_id: c.id, name: c.name, run_id: c.run_id },
    });
  }

  private async autoStop(nodeId: string, nodeName: string, c: InventoryContainer, t: Tracked): Promise<void> {
    t.attempted = true;
    try {
      const res = await this.opts.nodes.dockerAction(nodeId, { action: 'container.stop', target: c.id });
      t.orphan.stopped_at = new Date(this.now()).toISOString();
      if (!res.ok) t.orphan.stop_error = res.error?.message ?? 'stop failed';
    } catch (err) {
      t.orphan.stop_error = (err as Error).message;
    }
    this.opts.log?.('orphaned container auto-stopped', {
      node: nodeName,
      container: c.name,
      reason: t.orphan.reason,
      error: t.orphan.stop_error,
    });
    this.opts.events?.publish({
      type: 'docker.orphan_stopped',
      actor: 'system',
      ...(c.project_id ? { project_id: c.project_id } : {}),
      node_id: nodeId,
      summary: `stopped orphaned container ${c.name} on ${nodeName} (${t.orphan.reason.replace('_', ' ')})${
        t.orphan.stop_error ? `: ${t.orphan.stop_error}` : ''
      }`,
      data: { node_id: nodeId, container_id: c.id, reason: t.orphan.reason, error: t.orphan.stop_error },
    });
  }
}
