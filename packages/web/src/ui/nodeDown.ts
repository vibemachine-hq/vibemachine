/**
 * Live runs on a node that stopped reporting (VM-608, VM-683): the Dashboard run cards, the Board's live mark, the Runs
 * tab and the project header all say so instead of looking healthy.
 */
import { useQuery } from '@tanstack/react-query';
import type { Node, Run, UiMode } from '@vibem/shared';
import { api } from '../lib/api.js';
import { ago } from './format.js';
import { plainTerm } from './simple.js';
import { ACTIVE_RUN } from './slots.js';

/** A node that reports: not marked unreachable and a heartbeat in the last 2 min (as the node pill shows it). */
export function nodeReports(node: Node | undefined, now = Date.now()): boolean {
  const at = node?.last_heartbeat?.at;
  return !!node && node.status !== 'unreachable' && !!at && now - Date.parse(at) <= 120_000;
}

/** An active run whose node stopped reporting (VM-608); unplaced runs and ended runs never count. */
export function runNodeDown(run: Pick<Run, 'status'>, node: Node | undefined, now = Date.now()): boolean {
  return !!node && ACTIVE_RUN.has(run.status) && !nodeReports(node, now);
}

/**
 * "node pi5-master unreachable · last seen 7 min ago" (VM-683); simple mode "machine pi5-master offline · …", the words
 * of its pills (VM-2511).
 */
export function nodeDownText(
  node: Pick<Node, 'name' | 'last_heartbeat'>,
  mode: UiMode = 'expert',
  now = Date.now(),
): string {
  const at = node.last_heartbeat?.at;
  const what = `${plainTerm('node', mode)} ${node.name} ${mode === 'simple' ? 'offline' : 'unreachable'}`;
  return `${what}${at ? ` · last seen ${ago(at, now)}` : ''}`;
}

/** The node list (`NODES_KEYS.list` of the Nodes page: one cache entry for every screen). */
export function useNodesQuery() {
  return useQuery({
    queryKey: ['nodes', 'list'] as const,
    queryFn: async () => (await api.ops.listNodes({ query: { limit: 100 } })).items as Node[],
    refetchInterval: 30_000,
  });
}

/** The project's active runs whose node stopped reporting, with that node (VM-683). */
export function runsOnDownNodes(
  runs: readonly Run[],
  nodes: readonly Node[],
  projectId: string,
  now = Date.now(),
): { run: Run; node: Node }[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const out: { run: Run; node: Node }[] = [];
  for (const run of runs) {
    if (run.project_id !== projectId || !run.node_id) continue;
    const node = byId.get(run.node_id);
    if (node && runNodeDown(run, node, now)) out.push({ run, node });
  }
  return out;
}
