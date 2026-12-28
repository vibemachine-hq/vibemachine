/** A task's runs and address, apart from the drawer (VM-3085). */
import { useQuery } from '@tanstack/react-query';
import { type Project, type Run } from '@vibem/shared';
import { LIVE_STATUSES } from '../runs/model.js';
import { api } from '../../lib/api.js';

export const taskRunsKey = (id: string) => ['runs', 'task', id] as const;

/** The task's runs (newest first), shared by the Runs section and Start run (a run holding the task). */
export function useTaskRuns(taskId: string) {
  return useQuery({
    queryKey: taskRunsKey(taskId),
    queryFn: async () =>
      (
        (await api.ops.listRuns({ query: { filter: { task_ids: taskId }, limit: 50 } })) as {
          items: Run[];
        }
      ).items,
    // Tokens and cost of live runs (VM-2234: transcript entries refetch nothing).
    refetchInterval: (q) => (q.state.data?.some((r) => LIVE_STATUSES.has(r.status)) ? 30_000 : false),
  });
}

/** The standalone task page (VM-1017): same content as the drawer, deep-linkable, opens in its own window. */
export const taskPageHref = (project: Pick<Project, 'slug'>, key: string) =>
  `/projects/${encodeURIComponent(project.slug)}/tasks/${encodeURIComponent(key)}`;
