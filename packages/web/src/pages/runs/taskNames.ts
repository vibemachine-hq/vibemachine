import type { Task } from '@vibem/shared';
import { useTasksNamed } from '../board/useBoard.js';

/**
 * The project's tasks by id (key and title) for the runs list (VM-2200) and the containers (VM-2808): the board's own
 * query (same key, one list request, shared with the board), only once it is needed (`ids`: the tasks of listed runs),
 * with the older closed tasks once one of `ids` is among them (VM-3078).
 */
export function useProjectTaskNames(
  projectId: string,
  ids: readonly string[],
): ReadonlyMap<string, Pick<Task, 'key' | 'title'>> {
  return new Map((useTasksNamed(projectId, ids).data ?? []).map((t) => [t.id, t]));
}
