/**
 * Run slots shown on the Dashboard and the Nodes summary (task 398): one definition for both, so they never disagree.
 * The scheduler starts at most `cluster.max_parallel_runs` runs and each node at most its `capacity.max_runs`, so the
 * usable slots are the smaller of the cluster cap and the sum over ready nodes (no ready node = no slot).
 */
import { useQuery } from '@tanstack/react-query';
import type { Node } from '@vibem/shared';
import { api } from '../lib/api.js';

export type EffectiveConfig = {
  cluster?: { max_parallel_runs?: number };
  modes?: Record<string, { max_run_minutes?: number }>;
};

export const GLOBAL_EFFECTIVE_KEY = ['config', 'global-effective'] as const;

/** The effective global config (cluster cap, per-mode time limits). */
export function useGlobalEffectiveConfig() {
  return useQuery({
    queryKey: GLOBAL_EFFECTIVE_KEY,
    queryFn: async () =>
      (await api.ops.getConfig({ query: { effective: true } as never })).effective as EffectiveConfig,
    staleTime: 60_000,
  });
}

export function runSlots<N extends Pick<Node, 'capacity'>>(
  nodes: N[],
  isReady: (n: N) => boolean,
  clusterMax: number | undefined,
): number {
  const sum = nodes.filter(isReady).reduce((s, n) => s + (n.capacity.max_runs ?? 0), 0);
  return clusterMax == null ? sum : Math.min(sum, clusterMax);
}
