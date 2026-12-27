/** Hooks of the board's tasks (VM-3078, `boardData.ts`). */
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Task, TaskLinked, TaskSearchResult } from '@vibem/shared';
import { api } from '../../lib/api.js';
import { useDebounced } from '../SearchPage.js';
import { boardQuery, loadOlder, type BoardTask } from './boardData.js';

/** How long the search waits for the next key before it asks the master. */
const SEARCH_DEBOUNCE_MS = 250;

/** The project's tasks as the board holds them; `older`: also the closed ones the first load leaves out. */
export function useBoardTasks(
  projectId: string,
  { older = false, enabled = true }: { older?: boolean; enabled?: boolean } = {},
) {
  const client = useQueryClient();
  const q = useQuery({ ...boardQuery(projectId), enabled });
  const missing = older && enabled && !!q.data && !q.data.complete;
  // Its answer goes into the board's own query. No event reloads this key: what changes later reaches the board itself.
  const rest = useQuery({
    queryKey: ['board-older', projectId],
    queryFn: ({ signal }) => loadOlder(client, projectId, signal),
    enabled: missing,
    staleTime: 0,
    gcTime: 0,
  });
  return {
    ...q,
    data: q.data?.tasks,
    board: q.data,
    /** The older closed tasks were asked for and are on their way. */
    loadingOlder: missing && !rest.error,
    olderError: missing ? rest.error : null,
    retryOlder: () => void rest.refetch(),
  };
}

/** The board's tasks for naming those with `ids`: loaded only when there are any, older ones only when one is missing. */
export function useTasksNamed(projectId: string, ids: readonly string[]) {
  const have = useQuery({ ...boardQuery(projectId), enabled: false }).data;
  const known = new Set(have?.tasks.map((t) => t.id));
  return useBoardTasks(projectId, {
    enabled: ids.length > 0,
    older: have !== undefined && ids.some((id) => !known.has(id)),
  });
}

/**
 * The tasks with `text` in their key, title or description, asked from the master since cards have no description;
 * `ids` is undefined without a text, and while the first answer is on its way.
 */
export function useTaskSearch(projectId: string, text: string) {
  const wanted = text.trim();
  const q = useDebounced(wanted, SEARCH_DEBOUNCE_MS);
  const found = useQuery({
    queryKey: ['tasks', 'search', projectId, q],
    queryFn: async ({ signal }) => {
      const r = await api.ops.searchTasks({ params: { id: projectId }, query: { q } }, { signal });
      return { q, ids: new Set((r as TaskSearchResult).ids) as ReadonlySet<string> };
    },
    enabled: q !== '' && wanted !== '',
    // The last hits stay while the next ones load: rows do not come and go with every key.
    placeholderData: keepPreviousData,
  });
  return {
    ids: wanted ? found.data?.ids : undefined,
    pending: wanted !== '' && !found.error && found.data?.q !== wanted,
    error: wanted ? found.error : null,
    retry: () => void found.refetch(),
  };
}

/** `all` and the closed tasks `task`'s page names that the board has not loaded. */
export function useWithLinked(task: Task, all: readonly BoardTask[]): readonly BoardTask[] {
  const complete = useQuery({ ...boardQuery(task.project_id), enabled: false }).data?.complete;
  const linked = useQuery({
    queryKey: ['tasks', 'linked', task.id],
    queryFn: async () =>
      ((await api.ops.getLinkedTasks({ params: { id: task.id } })) as TaskLinked).items as BoardTask[],
    enabled: complete === false,
  });
  if (complete !== false || !linked.data) return all;
  const have = new Set(all.map((t) => t.id));
  return [...all, ...linked.data.filter((t) => !have.has(t.id))];
}
