/**
 * Run slots shown on the Dashboard and the Nodes summary (task 398): one definition for both, so they never disagree.
 * The scheduler starts at most `cluster.max_parallel_runs` runs and each node at most its `capacity.max_runs`, so the
 * usable slots are the smaller of the cluster cap and the sum over ready nodes (no ready node = no slot). A run's test
 * machine node (task VM-535) takes no runs and adds no slot.
 */
import { useQuery } from '@tanstack/react-query';
import { isTestNode, type Node, type Run } from '@vibem/shared';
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

export function runSlots<N extends Pick<Node, 'capacity'> & Partial<Pick<Node, 'labels'>>>(
  nodes: N[],
  isReady: (n: N) => boolean,
  clusterMax: number | undefined,
): number {
  const sum = nodes.filter((n) => isReady(n) && !isTestNode(n)).reduce((s, n) => s + (n.capacity.max_runs ?? 0), 0);
  return clusterMax == null ? sum : Math.min(sum, clusterMax);
}

export const ACTIVE_RUN = new Set(['queued', 'starting', 'running']);
/** Run modes that take a run slot (SPEC §7): controller and chat sessions do not (task 432). */
export const WORK_MODES = new Set(['dev', 'test', 'merge']);

/**
 * The runs against the slots (tasks 432, VM-358): work runs running / waiting, plus live controller/chat sessions,
 * which take no slot. The Dashboard KPI and the Nodes summary both count with it, from the same query.
 */
export function runKpi(runs: readonly Pick<Run, 'mode' | 'status'>[]): {
  running: number;
  waiting: number;
  sessions: number;
} {
  const active = runs.filter((r) => ACTIVE_RUN.has(r.status));
  const work = active.filter((r) => WORK_MODES.has(r.mode));
  const running = work.filter((r) => r.status === 'running').length;
  return {
    running,
    waiting: work.length - running,
    sessions: active.filter((r) => !WORK_MODES.has(r.mode) && r.status === 'running').length,
  };
}

/** Short enough for the KPI sub line at 1280 px (test session 43); the full meaning is in the title. */
export const sessionsNote = (n: number) => (n ? ` · ${n} session${n === 1 ? '' : 's'}` : '');

export const RUNS_OVERVIEW_KEY = ['runs', 'dashboard'] as const;

/** The latest runs (Dashboard and the Nodes summary share this query, so their counts agree; VM-358). */
export function useRunsOverview() {
  return useQuery({
    queryKey: RUNS_OVERVIEW_KEY,
    queryFn: async () => (await api.ops.listRuns({ query: { limit: 50 } })).items as Run[],
    refetchInterval: 30_000,
  });
}

/**
 * The Nodes summary's run line (VM-358): work runs against the work slots, waiting runs and sessions apart — the same
 * numbers as the Dashboard's Runs KPI. `slots` null = config not loaded yet; 0 = no ready node.
 */
export function nodesRunSummary(k: ReturnType<typeof runKpi>, slots: number | null): { value: string; text: string } {
  const rest = (k.waiting ? ` · ${k.waiting} starting or queued` : '') + sessionsNote(k.sessions);
  if (slots === 0) return { value: String(k.running), text: ` running · no run slots while no node is ready${rest}` };
  return { value: `${k.running}/${slots ?? '–'}`, text: ` run slots in use${rest}` };
}
