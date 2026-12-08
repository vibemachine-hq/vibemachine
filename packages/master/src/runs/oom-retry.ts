/**
 * Automatic retry of a run killed for its memory limit (task VM-322, owner request 2026-12-01): a work or research run
 * that ends
 * `failed` with reason `oom…` (its cgroup limit, reported by the node) starts again once with 1.5× its effective memory
 * limit, capped at the per-run max of the node it goes to — the same node when it can take the raised limit, else
 * another ready node whose per-run max and free allocatable memory fit. No retry when `resources.oom_retry` is `off`,
 * the run was itself such a retry (one per chain), the limit cannot grow anywhere, or no node has room; the reason is
 * reported (OOM health item). Pure: the run service supplies the nodes and their active runs.
 */
import { WORK_MODES, type Node, type Run } from '@vibem/shared';
import { requestedBy } from './resources.js';

/** `oom: the run exceeded its memory limit` (node, task 131) — not a child process killed in a run that went on. */
export const isOomFailure = (run: Pick<Run, 'status' | 'reason'>): boolean =>
  run.status === 'failed' && /^oom\b/i.test(run.reason ?? '');

export const OOM_RETRY_FACTOR = 1.5;

/** The modes retried after an OOM kill: the work modes and research (SPEC §4.7.1, DECISIONS VM-322; VM-1275). */
export const OOM_RETRY_MODES: readonly string[] = [...WORK_MODES, 'research'];

export type OomRetryPlan =
  | { retry: true; node: Pick<Node, 'id' | 'name'>; oldLimitMb: number; newLimitMb: number }
  | { retry: false; reason: string; oldLimitMb: number | null };

type PlanNode = Pick<Node, 'id' | 'name' | 'status' | 'effective_resources'>;

/**
 * Whether and where to retry `run` (already ended, `failed` with an OOM reason). `active(nodeId)` = the node's queued,
 * starting and running runs (their requests count against its allocatable memory).
 */
export function planOomRetry(
  run: Pick<Run, 'id' | 'mode' | 'status' | 'reason' | 'node_id' | 'resources'>,
  setting: 'on' | 'off',
  nodes: readonly PlanNode[],
  active: (nodeId: string) => readonly Pick<Run, 'resources'>[],
): OomRetryPlan | null {
  if (!isOomFailure(run) || !OOM_RETRY_MODES.includes(run.mode)) return null;
  const oldLimitMb = run.resources?.limits.memory_mb ?? null;
  if (setting === 'off') return { retry: false, reason: 'resources.oom_retry is off', oldLimitMb };
  if (run.resources?.limit_source === 'oom_retry') {
    return {
      retry: false,
      reason: `it was already the automatic retry of ${run.resources.oom_retry_of ?? 'a run'} killed for memory`,
      oldLimitMb,
    };
  }
  if (oldLimitMb === null) return { retry: false, reason: 'the run recorded no memory limit', oldLimitMb };
  const wanted = Math.ceil(oldLimitMb * OOM_RETRY_FACTOR);
  // The node the run was on first, then the others (by name, for a stable choice).
  const ordered = [
    ...nodes.filter((n) => n.id === run.node_id),
    ...nodes.filter((n) => n.id !== run.node_id).sort((a, b) => a.name.localeCompare(b.name)),
  ];
  const why: string[] = [];
  for (const node of ordered) {
    if (node.status !== 'ready') {
      if (node.id === run.node_id) why.push(`${node.name} is ${node.status}`);
      continue;
    }
    const max = node.effective_resources.limits_per_run_max.memory_mb;
    const limit = max === null ? wanted : Math.min(wanted, max);
    if (limit <= oldLimitMb) {
      why.push(`${node.name}'s per-run max is ${max} MB`);
      continue;
    }
    const alloc = node.effective_resources.allocatable.memory_mb;
    const free = alloc === null ? null : alloc - requestedBy(active(node.id)).memory_mb;
    if (free !== null && free < limit) {
      why.push(`${node.name} has ${Math.max(0, free)} MB free for ${limit} MB`);
      continue;
    }
    return { retry: true, node: { id: node.id, name: node.name }, oldLimitMb, newLimitMb: limit };
  }
  return {
    retry: false,
    reason: `no node can give it more than ${oldLimitMb} MB${why.length ? ` (${why.join('; ')})` : ''}`,
    oldLimitMb,
  };
}
