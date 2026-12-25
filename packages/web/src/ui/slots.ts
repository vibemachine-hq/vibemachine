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
 *
 * With `nodeState` (VM-609: the node's state by id, as `nodeState()` of the Nodes page), a running work run counts in
 * `running` only on a node whose slots are counted (`ready`, or a node not known here); one on an unreachable node is
 * `unreachable`, one on a cordoned or draining node `cordoned` — their slots are not in the total, so counting them
 * would read "4/1".
 */
export function runKpi(
  runs: readonly (Pick<Run, 'mode' | 'status'> & Partial<Pick<Run, 'node_id'>>)[],
  nodeState?: (nodeId: string) => string | undefined,
): {
  running: number;
  waiting: number;
  sessions: number;
  unreachable: number;
  cordoned: number;
} {
  const active = runs.filter((r) => ACTIVE_RUN.has(r.status));
  const work = active.filter((r) => WORK_MODES.has(r.mode));
  const live = work.filter((r) => r.status === 'running');
  const stateOf = (r: (typeof live)[number]) => (r.node_id && nodeState ? nodeState(r.node_id) : undefined);
  const unreachable = live.filter((r) => stateOf(r) === 'unreachable').length;
  const cordoned = live.filter((r) => stateOf(r) === 'cordoned' || stateOf(r) === 'draining').length;
  return {
    running: live.length - unreachable - cordoned,
    waiting: work.length - live.length,
    sessions: active.filter((r) => !WORK_MODES.has(r.mode) && r.status === 'running').length,
    unreachable,
    cordoned,
  };
}

/**
 * Used against total over the same nodes (VM-609): never more used than total — runs beyond it (the limit lowered
 * while they ran) and runs on nodes whose slots are not counted are named apart: ` · 3 on unreachable nodes`.
 */
export function slotUse(
  k: Pick<ReturnType<typeof runKpi>, 'running' | 'unreachable' | 'cordoned'>,
  slots: number | null | undefined,
): { used: number; note: string } {
  const over = slots == null ? 0 : Math.max(0, k.running - slots);
  const note =
    (over ? ` · ${over} over the limit` : '') +
    (k.unreachable ? ` · ${k.unreachable} on unreachable node${k.unreachable === 1 ? '' : 's'}` : '') +
    (k.cordoned ? ` · ${k.cordoned} on cordoned node${k.cordoned === 1 ? '' : 's'}` : '');
  return { used: k.running - over, note };
}

/** Short enough for the KPI sub line at 1280 px (test session 43); the full meaning is in the title. */
export const sessionsNote = (n: number) => (n ? ` · ${n} session${n === 1 ? '' : 's'}` : '');

export const RUNS_OVERVIEW_KEY = ['runs', 'dashboard'] as const;

export type RunPage = { items: Run[]; next_cursor?: string | null };
/** `GET /runs` as the overview calls it (injected in tests). */
export type ListRuns = (query: Record<string, string | number>) => Promise<RunPage>;

/** Page size and the most pages the overview reads: 2000 active runs is far beyond any cluster's slots. */
const ACTIVE_PAGE = 500;
const ACTIVE_MAX_PAGES = 4;

/**
 * Every active run (VM-695): a `filter[status]` query for queued, starting and running runs, following `next_cursor`,
 * so an old run still running counts however many newer runs ended (the newest 50 missed it: "0 running" beside three
 * live runs).
 */
export async function fetchActiveRuns(list: ListRuns): Promise<Run[]> {
  const out: Run[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < ACTIVE_MAX_PAGES; page++) {
    const res = await list({
      'filter[status]': [...ACTIVE_RUN].join(','),
      limit: ACTIVE_PAGE,
      ...(cursor ? { cursor } : {}),
    });
    out.push(...res.items);
    cursor = res.next_cursor ?? undefined;
    if (!cursor) break;
  }
  return out;
}

/**
 * The active runs (queued, starting, running): the Dashboard, the Nodes summary and the project header share this
 * query, so their counts agree (VM-358); a status query, not the newest N runs (VM-695).
 */
export function useRunsOverview() {
  return useQuery({
    queryKey: RUNS_OVERVIEW_KEY,
    queryFn: () => fetchActiveRuns(async (query) => (await api.ops.listRuns({ query: query as never })) as RunPage),
    refetchInterval: 30_000,
  });
}

/**
 * The Nodes summary's run line (VM-358): work runs against the work slots, waiting runs and sessions apart — the same
 * numbers as the Dashboard's Runs KPI. `slots` null = config not loaded yet; 0 = no ready node.
 */
export function nodesRunSummary(k: ReturnType<typeof runKpi>, slots: number | null): { value: string; text: string } {
  // No ready node: nothing to be over; the runs still on other nodes are named.
  const { used, note } = slotUse(k, slots === 0 ? null : slots);
  const rest = note + (k.waiting ? ` · ${k.waiting} starting or queued` : '') + sessionsNote(k.sessions);
  if (slots === 0) return { value: String(k.running), text: ` running · no run slots while no node is ready${rest}` };
  return { value: `${used}/${slots ?? '–'}`, text: ` run slots in use${rest}` };
}
