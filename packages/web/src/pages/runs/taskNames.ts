import type { Task } from '@vibem/shared';
import { useQuery } from '@tanstack/react-query';
import { boardKey, loadBoard } from '../board/model.js';

/**
 * The project's tasks by id (key and title) for the runs list (VM-2200) and the containers (VM-2808): the board's own query (same key, one list
 * request, shared with the board), only once it is needed (a listed run has tasks).
 */
export function useProjectTaskNames(
  projectId: string,
  enabled: boolean,
): ReadonlyMap<string, Pick<Task, 'key' | 'title'>> {
  const q = useQuery({
    queryKey: boardKey(projectId),
    queryFn: ({ signal }) => loadBoard(projectId, undefined, signal),
    enabled,
    staleTime: 60_000,
  });
  return new Map((q.data ?? []).map((t) => [t.id, t]));
}
