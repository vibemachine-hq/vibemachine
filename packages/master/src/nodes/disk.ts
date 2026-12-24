/**
 * Disk quotas and node GC on the master (task 132, SPEC §4.7.1). Each heartbeat carries the node's VibeMachine disk
 * usage (`disk_usage`) and every run's own usage (`run_disk_mb`). The monitor:
 *
 * - warns once per run at {@link RUN_DISK_WARN} of the run's `disk_gb` limit (config `resources.limits.disk_gb`,
 *   task 212; the node's `limits_per_run_max.disk_gb` for runs from before) and stops the run at 100 % with reason `disk_quota`, an inbox
 *   item and `run.ended`, and asks the node to stop its session right away (`run.stop`, task 256; the orphan handling
 *   of task 234 stays the fallback when the node does not answer);
 * - starts a node GC (`disk.gc`, protocol 6) when usage is above the node's GC threshold (setting
 *   `disk.gc_threshold_pct`, default 90 %) of its budget or its images/caches exceed their own budgets (task VM-134), at
 *   most every {@link DISK_GC_COOLDOWN_MS}, freeing down to `disk.gc_target_pct` (default 80 %); when the GC cannot get below the
 *   threshold the node stops accepting runs (`effective_resources.disk.accepting_runs`) and a `health` inbox item tells
 *   the owner (once per episode, key {@link diskFullKey}; resolved when the pressure is gone, task VM-166).
 *
 * The run stopped at its quota gets a `health` item too (key `disk-quota:<run>`).
 */
import {
  nodeSetting,
  RUN_DISK_WARN,
  type JsonObject,
  type Node,
  type NodeDiskGcResult,
  type NodeHeartbeat,
} from '@vibem/shared';
import type { NodeDiskGcMessage } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import { HealthItems } from '../inbox/health.js';

/** Key of a node's "disk budget full" health item. */
export const diskFullKey = (nodeId: string) => `disk-full:${nodeId}`;

/** Minimum time between two automatic GCs of a node. */
export const DISK_GC_COOLDOWN_MS = 10 * 60_000;
/** Projects without a live run and none created or ended for this long are inactive (their caches are GC candidates). */
export const PROJECT_INACTIVE_AFTER_MS = 7 * 24 * 3600_000;

const ACTIVE_RUN_STATUSES = ['queued', 'starting', 'running'] as const;
const ACTIVE_RUN: ReadonlySet<string> = new Set(ACTIVE_RUN_STATUSES);

export interface DiskMonitorOptions {
  repos: Pick<Repositories, 'runs' | 'projects' | 'inbox'>;
  events?: EventBus;
  transaction?: <T>(fn: () => T) => T;
  now: () => number;
  /** Sends `disk.gc` to the node (NodeService). */
  gc: (nodeId: string, input: Omit<NodeDiskGcMessage, 'type' | 'request_id'>) => Promise<NodeDiskGcResult>;
  /** `run.stop` on the run's node (NodeService.stopRun, task 256); best effort. */
  stopOnNode?: (nodeId: string, runId: string, reason: string) => Promise<unknown>;
  onError?: (err: unknown) => void;
}

export class NodeDiskMonitor {
  private readonly warned = new Set<string>();
  private readonly lastGc = new Map<string, number>();
  private readonly inflight = new Set<string>();
  private readonly health: HealthItems;

  constructor(private readonly opts: DiskMonitorOptions) {
    this.health = new HealthItems({ repos: opts.repos, events: opts.events, now: opts.now });
  }

  /** The GC input for a node: every project with its state, the node's active runs. */
  gcInput(nodeId: string, targetMb: number, dryRun: boolean): Omit<NodeDiskGcMessage, 'type' | 'request_id'> {
    const now = this.opts.now();
    const since = new Date(now - PROJECT_INACTIVE_AFTER_MS).toISOString();
    const { runs } = this.opts.repos;
    const recent = new Set([...runs.list({ since }), ...runs.list({ ended_since: since })].map((r) => r.project_id));
    // A live run works with its project's cache, whatever the project's status and the run's age (VM-2421).
    const live = ACTIVE_RUN_STATUSES.flatMap((status) => runs.list({ status }));
    const inUse = new Set(live.map((r) => r.project_id));
    const projects = this.opts.repos.projects.list().map((p) => ({
      id: p.id,
      slug: p.slug,
      state:
        inUse.has(p.id) || (p.status === 'active' && recent.has(p.id))
          ? ('active' as const)
          : p.status === 'archived'
            ? ('archived' as const)
            : ('inactive' as const),
    }));
    const active_runs = live.filter((r) => r.node_id === nodeId).map((r) => r.id);
    return { target_mb: Math.max(0, Math.floor(targetMb)), dry_run: dryRun, projects, active_runs };
  }

  /** Called with every stored heartbeat; `node` already reflects it (`effective_resources`). */
  onHeartbeat(node: Node, heartbeat: NodeHeartbeat, proto: number): void {
    try {
      this.checkRuns(node, heartbeat);
      this.checkNode(node, proto);
    } catch (err) {
      this.opts.onError?.(err);
    }
  }

  private checkRuns(node: Node, heartbeat: NodeHeartbeat): void {
    const nodeMaxGb = node.effective_resources.limits_per_run_max.disk_gb;
    if (!heartbeat.run_disk_mb) return;
    for (const [runId, mb] of Object.entries(heartbeat.run_disk_mb)) {
      const run = this.opts.repos.runs.get(runId);
      if (!run || run.node_id !== node.id || !ACTIVE_RUN.has(run.status)) {
        this.warned.delete(runId);
        continue;
      }
      // The run's own `disk_gb` limit (task 212); runs from before use the node's per-run max.
      const limitGb = run.resources?.limits.disk_gb ?? nodeMaxGb;
      if (limitGb === null) continue;
      const limitMb = limitGb * 1024;
      if (mb >= limitMb) {
        this.warned.delete(runId);
        this.stopRun(run.id, run.project_id, mb, limitMb);
        // The container keeps writing until it is gone: stop it now instead of after the orphan grace (task 256).
        void this.opts.stopOnNode?.(node.id, run.id, 'disk_quota').catch((err: unknown) => this.opts.onError?.(err));
      } else if (mb >= limitMb * RUN_DISK_WARN && !this.warned.has(runId)) {
        this.warned.add(runId);
        this.opts.events?.publish({
          type: 'run.disk_warning',
          project_id: run.project_id,
          actor: 'system',
          run_id: run.id,
          node_id: node.id,
          summary: `run uses ${Math.round(mb)} MB of its ${Math.round(limitMb)} MB disk quota`,
          data: { run_id: run.id, used_mb: mb, limit_mb: limitMb },
        });
      }
    }
  }

  private stopRun(runId: string, projectId: string, usedMb: number, limitMb: number): void {
    const work = () => {
      const run = this.opts.repos.runs.update(runId, {
        status: 'stopped',
        reason: 'disk_quota',
        ended_at: new Date(this.opts.now()).toISOString(),
      });
      this.opts.events?.publish({
        type: 'run.ended',
        project_id: projectId,
        actor: 'system',
        summary: 'run stopped: disk quota exceeded',
        run_id: runId,
        data: { run: run ?? null, reason: 'disk_quota', used_mb: usedMb, limit_mb: limitMb } as unknown as JsonObject,
      });
      this.health.raise({
        key: `disk-quota:${runId}`,
        project_id: projectId,
        run_id: runId,
        title: `Run stopped: disk quota exceeded (${Math.round(usedMb)} of ${Math.round(limitMb)} MB)`,
        context:
          'The run wrote more than its disk quota (workspace + container layer) and was stopped. Raise the ' +
          "project's `resources.limits.disk_gb` (`vibem config set`; at most the node's `limits_per_run_max.disk_gb`) " +
          'or make the task produce less data (build outputs, caches).',
      });
    };
    const atomic = () => (this.opts.transaction ? this.opts.transaction(work) : work());
    if (this.opts.events) this.opts.events.atomic(atomic);
    else atomic();
  }

  private checkNode(node: Node, proto: number): void {
    const disk = node.effective_resources.disk;
    if (!disk.pressure) {
      this.health.resolve(diskFullKey(node.id), `${node.name} is below its disk threshold again`);
      return;
    }
    if (proto < DISK_GC_PROTOCOL || this.inflight.has(node.id) || disk.budget_mb === null) return;
    const last = this.lastGc.get(node.id);
    const now = this.opts.now();
    if (last !== undefined && now - last < DISK_GC_COOLDOWN_MS) return;
    this.lastGc.set(node.id, now);
    this.inflight.add(node.id);
    const target = gcTargetMb(node);
    const threshold = nodeSetting(node.settings, 'disk.gc_threshold_pct') / 100;
    const input = this.gcInput(node.id, target, false);
    void this.opts
      .gc(node.id, input)
      .then((result) => {
        this.opts.events?.publish({
          type: 'node.disk_gc',
          actor: 'system',
          node_id: node.id,
          summary: `disk GC on ${node.name}: ${result.before_mb} → ${result.after_mb} MB (${result.items.length} items)`,
          data: result as unknown as JsonObject,
        });
        if (result.after_mb > Math.min(disk.budget_mb! * threshold, target)) {
          // Still over the threshold: say so once per episode; the node takes no runs while it stays there.
          this.raiseFull(node, result, disk.budget_mb!);
        }
      })
      .catch((err: unknown) => this.opts.onError?.(err))
      .finally(() => this.inflight.delete(node.id));
  }

  private raiseFull(node: Node, result: NodeDiskGcResult, budgetMb: number): void {
    this.health.raise({
      key: diskFullKey(node.id),
      node_id: node.id,
      title: `Node ${node.name}: disk budget full after GC (${Math.round(result.after_mb)} of ${Math.round(budgetMb)} MB)`,
      context:
        `The disk GC freed ${result.items.reduce((s, i) => s + i.freed_mb, 0).toFixed(1)} MB but VibeMachine still ` +
        `uses ${result.after_mb} MB of the node's ${budgetMb} MB budget. While usage stays above ` +
        `${nodeSetting(node.settings, 'disk.gc_threshold_pct')}% (or images/caches above their own budgets) the node ` +
        `takes no new runs. Free space (archive projects, remove images: \`vibem node gc ${node.name}\`), or raise ` +
        `\`allocatable.disk_gb\` (\`vibem node set ${node.name} --allocatable disk_gb=…\`).` +
        '\n\nThis item resolves itself when the node is below the threshold again.',
    });
  }
}

/**
 * What a node GC frees down to (task VM-134): the GC target share of the budget, lower when images or caches exceed
 * their own budgets (by what they hold above the target share of those budgets).
 */
export function gcTargetMb(node: Pick<Node, 'settings' | 'effective_resources' | 'last_heartbeat'>): number {
  const disk = node.effective_resources.disk;
  const share = nodeSetting(node.settings, 'disk.gc_target_pct') / 100;
  let target = (disk.budget_mb ?? 0) * share;
  const usage = node.last_heartbeat?.disk_usage;
  if (usage && disk.used_mb !== null) {
    let excess = 0;
    for (const k of ['images', 'caches'] as const) {
      const cap = nodeSetting(node.settings, `disk.${k}_budget_gb`);
      if (cap !== null) excess += Math.max(0, usage[`${k}_mb`] - cap * 1024 * share);
    }
    if (excess > 0) target = Math.min(target, Math.max(0, disk.used_mb - excess));
  }
  return Math.round(target);
}

/** First protocol with `disk.gc` (task 132). */
export const DISK_GC_PROTOCOL = 6;
