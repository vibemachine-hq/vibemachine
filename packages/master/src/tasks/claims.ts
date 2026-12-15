import type { Run, Task } from '@vibem/shared';
import type { Repositories } from '../db/index.js';

type Runs = Pick<Repositories, 'runs'>;
type Target = Pick<Task, 'id' | 'project_id'>;

/** task_ids also feeds cost attribution and summaries. A rejection or steer ends the claim only (VM-2021). */
export function claimIds(run: Run): string[] {
  const withdrawn = run.stamps.withdrawn_task_ids;
  return withdrawn ? run.task_ids.filter((id) => !withdrawn.includes(id)) : run.task_ids;
}

export function withdraw(repos: Runs, run: Run, id: string): void {
  repos.runs.update(run.id, { stamps: { withdrawn_task_ids: [...(run.stamps.withdrawn_task_ids ?? []), id] } });
}

/** Older masters could leave multiple live listings. Prefer the newest run (monotonic ULID), independent
 * of later pushes or status updates. A test session and a work run can both hold a merged review. */
export function activeHolders(repos: Runs, task: Target): Run[] {
  return (['queued', 'starting', 'running', 'idle'] as const)
    .flatMap((status) => repos.runs.list({ project_id: task.project_id, status }))
    .filter((r) => r.mode !== 'controller' && claimIds(r).includes(task.id))
    .sort((a, b) => b.id.localeCompare(a.id));
}

export function holds(repos: Runs, run: Run | undefined, task: Target): boolean {
  if (!run || !claimIds(run).includes(task.id)) return false;
  const holder = activeHolders(repos, task).find(
    (r) => r.mode !== 'chat' && (r.mode === 'test') === (run.mode === 'test'),
  );
  return !holder || holder.id === run.id;
}

/** Legacy listings can outlive even the replacement run. Its merged review belongs to that later attempt. */
export function superseded(run: Run, task: Task): boolean {
  return Object.values(task.merged ?? {}).some((m) => m.run_id !== null && m.run_id > run.id);
}
