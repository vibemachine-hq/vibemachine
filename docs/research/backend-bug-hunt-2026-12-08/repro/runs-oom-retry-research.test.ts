// VM-1223 repro: SPEC §4.7.1 ("a dev/test/merge/research run that ends `failed` with reason `oom…` starts again once")
// and DECISIONS 2026-12-02 (VM-322: "Research runs count as work runs here too") — but planOomRetry only plans for
// WORK_MODES (dev/test/merge): an OOM-killed research run is never retried and run.ended carries no oom_retry reason.
import type { Node, Run } from '@vibem/shared';
import { expect, it } from 'vitest';
import { planOomRetry } from '../../../../packages/master/src/runs/oom-retry.js';

const node = {
  id: 'deck',
  name: 'deck',
  status: 'ready',
  effective_resources: {
    limits_per_run_max: { cpus: 4, memory_mb: 12_000, disk_gb: 50 },
    allocatable: { cpus: 4, memory_mb: 16_000, pids: null, disk_gb: null },
  },
} as unknown as Pick<Node, 'id' | 'name' | 'status' | 'effective_resources'>;

it('an OOM-killed research run is retried like a work run', () => {
  const killed = {
    id: 'R1',
    mode: 'research',
    status: 'failed',
    reason: 'oom: the run exceeded its memory limit',
    node_id: 'deck',
    resources: {
      limits: { cpus: 2, memory_mb: 4096, pids: 1024, disk_gb: 20 },
      requests: { cpus: 1, memory_mb: 2048, pids: 1024, disk_gb: 20 },
    },
  } as unknown as Run;
  // Fails today: null (no plan at all: research is not in WORK_MODES).
  expect(planOomRetry(killed, 'on', [node], () => [])).toEqual({
    retry: true,
    node: { id: 'deck', name: 'deck' },
    oldLimitMb: 4096,
    newLimitMb: 6144,
  });
});
