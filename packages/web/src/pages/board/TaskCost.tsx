/**
 * Task cost on the board and the task page (VM-1748): each task's share of the work runs that took it, from
 * `GET /projects/:id/task-costs` (the split of the Usage page's cost per finished task), and the outlier mark when it
 * passes `budget.task_cost_outlier` × the project's median for its size.
 */
import { useQuery } from '@tanstack/react-query';
import { createContext, useMemo } from 'react';
import type { TaskCost, TaskCosts } from '@vibem/shared';
import { api } from '../../lib/api.js';
import { usd } from '../../ui/format.js';

export const taskCostsKey = (projectId: string) => ['usage', 'task-costs', projectId] as const;

/** Task id → its cost, for the cards of the board. */
export const TaskCostIndex = createContext<ReadonlyMap<string, TaskCost>>(new Map());

export function useTaskCosts(projectId: string) {
  return useQuery({
    queryKey: taskCostsKey(projectId),
    queryFn: async () => (await api.ops.getTaskCosts({ params: { id: projectId } })) as TaskCosts,
    staleTime: 60_000,
  });
}

/** Task id → its cost of the project's task costs. */
export function useTaskCostIndex(projectId: string): ReadonlyMap<string, TaskCost> {
  const q = useTaskCosts(projectId);
  return useMemo(() => new Map((q.data?.items ?? []).map((c) => [c.task_id, c])), [q.data]);
}

/** Why a task is marked: its cost against the median of its size. */
export function outlierText(cost: TaskCost, costs: Pick<TaskCosts, 'factor' | 'median_usd'> | undefined): string {
  const med = costs?.median_usd[cost.size];
  if (!cost.outlier || !med || !costs?.factor) return '';
  return `${usd(cost.cost_usd)} is ${(Math.round((cost.cost_usd / med) * 10) / 10).toString()}× the median of finished size ${cost.size} tasks (${usd(med)}); the alert is at ${costs.factor.toString()}×`;
}

/** "$1.23" on a card, red with a warning sign when the task costs an outlier. */
export function CostMark({ cost, prefix = '' }: { cost: TaskCost | undefined; prefix?: string }) {
  if (!cost || cost.cost_usd <= 0) return null;
  const runs = `${cost.runs.toString()} work run${cost.runs === 1 ? '' : 's'}`;
  return (
    <span
      data-testid="task-cost"
      data-outlier={cost.outlier ? '' : undefined}
      className={`shrink-0 font-mono ${cost.outlier ? 'font-semibold text-red' : ''}`}
      title={
        cost.outlier
          ? `Costly task: ${usd(cost.cost_usd)} over ${runs}, more than the alert allows for its size`
          : `Cost so far: ${usd(cost.cost_usd)} over ${runs}`
      }
    >
      {`${prefix}${cost.outlier ? '⚠ ' : ''}${usd(cost.cost_usd)}`}
    </span>
  );
}
