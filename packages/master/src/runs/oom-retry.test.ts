// Automatic retry after an OOM kill (task VM-322): 1.5× the limit, capped at the node's per-run max, on the same node
// first, another node with room else; never twice in a chain, never when off, never without room.
import type { Node, Run } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { isOomFailure, planOomRetry } from './oom-retry.js';

type PlanNode = Pick<Node, 'id' | 'name' | 'status' | 'effective_resources'>;
const node = (id: string, maxMb: number | null, allocMb: number | null = 16_000, status: Node['status'] = 'ready') =>
  ({
    id,
    name: id,
    status,
    effective_resources: {
      limits_per_run_max: { cpus: 4, memory_mb: maxMb, disk_gb: 50 },
      allocatable: { cpus: 4, memory_mb: allocMb, pids: null, disk_gb: null },
    },
  }) as unknown as PlanNode;
const killed = (extra: Partial<Run['resources']> = {}, mode: Run['mode'] = 'dev') =>
  ({
    id: 'R1',
    mode,
    status: 'failed',
    reason: 'oom: the run exceeded its memory limit',
    node_id: 'deck',
    resources: {
      limits: { cpus: 2, memory_mb: 4096, pids: 1024, disk_gb: 20 },
      requests: { cpus: 1, memory_mb: 2048, pids: 1024, disk_gb: 20 },
      ...extra,
    },
  }) as Run;
const none = () => [];

describe('planOomRetry (task VM-322)', () => {
  it('only OOM kills of work runs', () => {
    expect(isOomFailure({ status: 'failed', reason: 'oom: the run exceeded its memory limit' })).toBe(true);
    expect(isOomFailure({ status: 'failed', reason: 'exit 1' })).toBe(false);
    expect(isOomFailure({ status: 'succeeded', reason: 'oom: …' })).toBe(false);
    expect(planOomRetry(killed({}, 'controller'), 'on', [node('deck', 12_000)], none)).toBeNull();
    expect(planOomRetry({ ...killed(), reason: 'exit 2' }, 'on', [node('deck', 12_000)], none)).toBeNull();
  });

  it('1.5× on the same node, capped at its per-run max', () => {
    expect(planOomRetry(killed(), 'on', [node('pi', 16_000), node('deck', 12_000)], none)).toEqual({
      retry: true,
      node: { id: 'deck', name: 'deck' },
      oldLimitMb: 4096,
      newLimitMb: 6144,
    });
    expect(planOomRetry(killed(), 'on', [node('deck', 5000)], none)).toMatchObject({ retry: true, newLimitMb: 5000 });
  });

  it('another node when the same one is at its max or has no room; none → the reason', () => {
    // Already at deck's max (e.g. resources.limits.memory_mb null = the node max): only a bigger node helps.
    expect(planOomRetry(killed(), 'on', [node('deck', 4096), node('pi', 16_000)], none)).toMatchObject({
      retry: true,
      node: { name: 'pi' },
      newLimitMb: 6144,
    });
    // deck's other runs reserve most of its memory.
    const busy = (id: string) =>
      id === 'deck' ? [{ resources: killed().resources }, { resources: killed().resources }] : [];
    expect(planOomRetry(killed(), 'on', [node('deck', 12_000, 8000), node('pi', 16_000)], busy)).toMatchObject({
      retry: true,
      node: { name: 'pi' },
    });
    const refused = planOomRetry(killed(), 'on', [node('deck', 4096), node('pi', 8000, 4000)], none);
    expect(refused).toEqual({
      retry: false,
      oldLimitMb: 4096,
      reason: "no node can give it more than 4096 MB (deck's per-run max is 4096 MB; pi has 4000 MB free for 6144 MB)",
    });
    expect(planOomRetry(killed(), 'on', [node('deck', 12_000, 16_000, 'unreachable')], none)).toMatchObject({
      retry: false,
      reason: 'no node can give it more than 4096 MB (deck is unreachable)',
    });
  });

  it('once per chain, and not when off', () => {
    const retried = killed({ limit_source: 'oom_retry', oom_retry_of: 'R0' });
    expect(planOomRetry(retried, 'on', [node('deck', 16_000)], none)).toEqual({
      retry: false,
      oldLimitMb: 4096,
      reason: 'it was already the automatic retry of R0 killed for memory',
    });
    expect(planOomRetry(killed(), 'off', [node('deck', 16_000)], none)).toMatchObject({
      retry: false,
      reason: 'resources.oom_retry is off',
    });
  });
});
