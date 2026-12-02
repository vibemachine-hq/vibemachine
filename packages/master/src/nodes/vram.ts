/**
 * GPU VRAM monitoring on the master (SPEC §4.8, task VM-191). Most GPUs cannot cap a container's VRAM, so the node
 * reports what each run's processes use (`run_vram_mb`, where the vendor tool tells per-process use) and the master
 * checks it against the run's GPU request (`run.resources.gpu.vram_mb`). By the run's project config
 * `gpu.enforce_vram`:
 *
 * - `warn` (default): once per run, an `info` line in the run's system log, a `run.vram_warning` event and a `health`
 *   inbox item (key `vram:<run>`);
 * - `stop`: the run is stopped with reason `vram_quota` (`run.ended`, a health item `vram-quota:<run>`, the system log)
 *   and the node is asked to stop its session right away (`run.stop`), like the disk quota.
 *
 * Runs without a `vram_mb` are never checked.
 */
import type { GpuEnforceVram, JsonObject, Node, NodeHeartbeat, Run } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import { HealthItems } from '../inbox/health.js';
import type { RunLogService } from '../runs/run-log.js';

const ACTIVE_RUN = new Set(['queued', 'starting', 'running']);

/** Key of a run's VRAM warning health item. */
export const vramWarnKey = (runId: string) => `vram:${runId}`;
/** Key of the health item of a run stopped for its VRAM. */
export const vramQuotaKey = (runId: string) => `vram-quota:${runId}`;

export interface VramMonitorOptions {
  repos: Pick<Repositories, 'runs' | 'inbox'>;
  events?: EventBus;
  transaction?: <T>(fn: () => T) => T;
  now: () => number;
  /** `gpu.enforce_vram` of a project's effective config. */
  enforce: (projectId: string) => GpuEnforceVram;
  runLog?: Pick<RunLogService, 'record'>;
  /** `run.stop` on the run's node (NodeService.stopRun); best effort. */
  stopOnNode?: (nodeId: string, runId: string, reason: string) => Promise<unknown>;
  onError?: (err: unknown) => void;
}

export class NodeVramMonitor {
  /** Runs already warned (one warning per run). */
  private readonly warned = new Set<string>();
  private readonly health: HealthItems;

  constructor(private readonly opts: VramMonitorOptions) {
    this.health = new HealthItems({ repos: opts.repos, events: opts.events, now: opts.now });
  }

  /** Called with every stored heartbeat. */
  onHeartbeat(node: Pick<Node, 'id' | 'name'>, heartbeat: NodeHeartbeat): void {
    const usage = heartbeat.run_vram_mb;
    if (!usage) return;
    for (const [runId, usedMb] of Object.entries(usage)) {
      try {
        this.check(node, runId, usedMb);
      } catch (err) {
        this.opts.onError?.(err);
      }
    }
  }

  private check(node: Pick<Node, 'id' | 'name'>, runId: string, usedMb: number): void {
    const run = this.opts.repos.runs.get(runId);
    if (!run || run.node_id !== node.id || !ACTIVE_RUN.has(run.status)) {
      this.warned.delete(runId);
      return;
    }
    const limitMb = run.resources?.gpu?.vram_mb;
    if (!limitMb || !(usedMb > limitMb)) return;
    if (this.opts.enforce(run.project_id) === 'stop') {
      this.warned.delete(runId);
      this.stop(run, node, usedMb, limitMb);
      // The processes keep the VRAM until the container is gone: stop it now (the orphan handling is the fallback).
      void this.opts.stopOnNode?.(node.id, run.id, 'vram_quota').catch((err: unknown) => this.opts.onError?.(err));
      return;
    }
    if (this.warned.has(runId)) return;
    this.warned.add(runId);
    this.warn(run, node, usedMb, limitMb);
  }

  private warn(run: Run, node: Pick<Node, 'id' | 'name'>, usedMb: number, limitMb: number): void {
    const line = `GPU memory above the limit: ${mb(usedMb)} of ${mb(limitMb)} MB VRAM (gpu.enforce_vram: warn)`;
    this.opts.runLog?.record(run.id, { step: 'session', state: 'info', detail: line });
    this.opts.events?.publish({
      type: 'run.vram_warning',
      project_id: run.project_id,
      actor: 'system',
      run_id: run.id,
      node_id: node.id,
      summary: `run uses ${mb(usedMb)} MB of its ${mb(limitMb)} MB VRAM limit`,
      data: { run_id: run.id, used_mb: usedMb, limit_mb: limitMb, enforce: 'warn' },
    });
    this.health.raise({
      key: vramWarnKey(run.id),
      project_id: run.project_id,
      run_id: run.id,
      title: `Run above its VRAM limit (${mb(usedMb)} of ${mb(limitMb)} MB on ${node.name})`,
      context:
        'The run’s GPU processes use more VRAM than its GPU request allows (`vram_mb`). GPUs cannot cap VRAM, so ' +
        'the run keeps going and may starve other runs on a shared GPU. Raise `vram_mb` in the task’s ' +
        '`requirements.gpu` or the project’s `resources.limits.gpu`, or set `gpu.enforce_vram` to `stop` to stop ' +
        'such runs (`vibem config set gpu.enforce_vram stop`).',
    });
  }

  private stop(run: Run, node: Pick<Node, 'id' | 'name'>, usedMb: number, limitMb: number): void {
    const work = () => {
      const updated = this.opts.repos.runs.update(run.id, {
        status: 'stopped',
        reason: 'vram_quota',
        ended_at: new Date(this.opts.now()).toISOString(),
      });
      this.opts.events?.publish({
        type: 'run.ended',
        project_id: run.project_id,
        actor: 'system',
        summary: 'run stopped: VRAM limit exceeded',
        run_id: run.id,
        data: {
          run: updated ?? null,
          reason: 'vram_quota',
          used_mb: usedMb,
          limit_mb: limitMb,
        } as unknown as JsonObject,
      });
      this.health.raise({
        key: vramQuotaKey(run.id),
        project_id: run.project_id,
        run_id: run.id,
        title: `Run stopped: VRAM limit exceeded (${mb(usedMb)} of ${mb(limitMb)} MB on ${node.name})`,
        context:
          'The run’s GPU processes used more VRAM than its GPU request allows (`vram_mb`) and `gpu.enforce_vram` is ' +
          '`stop`. Raise `vram_mb` in the task’s `requirements.gpu` or the project’s `resources.limits.gpu`, make the ' +
          'task use less GPU memory (smaller batches or models), or set `gpu.enforce_vram` to `warn`.',
      });
    };
    const atomic = () => (this.opts.transaction ? this.opts.transaction(work) : work());
    if (this.opts.events) this.opts.events.atomic(atomic);
    else atomic();
    this.opts.runLog?.record(run.id, {
      step: 'end',
      state: 'failed',
      detail: `stopped: ${mb(usedMb)} MB VRAM above the ${mb(limitMb)} MB limit (gpu.enforce_vram: stop)`,
      hint: "Raise the GPU request's vram_mb or set gpu.enforce_vram to warn.",
    });
  }
}

const mb = (n: number) => Math.round(n);
