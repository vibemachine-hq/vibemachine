/**
 * Orphan detection (SPEC §17.28 hygiene, task 234): a managed container whose run has ended (or is unknown to this
 * master) or whose project is archived (or unknown) is an orphan. Orphans are flagged in the inventory views; running
 * ones are stopped after a grace period through the node's `docker.action` (task 233). A test stack a run left behind
 * is reported once as `run.leftover` activity (and by `leftovers(runId)` for the run summary).
 * Only containers labelled `vibem.node=<id of the reporting node>` count (task 232): nodes and other masters may share
 * one Docker daemon, and their containers (or unlabelled ones of older versions) are never this node's orphans.
 */
import { TERMINAL_RUN_STATUSES } from '../auth/tokens.js';
import { VIBEM_LABELS, type ContainerOrphan, type InventoryContainer, type ORPHAN_REASONS } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import type { NodeService } from './service.js';

/** Default grace period before a running orphan is stopped. */
export const ORPHAN_GRACE_MS = 10 * 60_000;
/** How often `start()` sweeps. */
export const ORPHAN_SWEEP_MS = 60_000;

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
    // A workspace terminal's container (task 481) carries the terminal id as its run label; the node reaps it.
    if (c.run_id && c.labels[VIBEM_LABELS.kind] !== 'terminal') {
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
